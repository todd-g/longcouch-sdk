import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  raceLobby,
  blockingSeat,
  maxLead,
  maxAdaptiveLead,
  peerLeadBudget,
  observePeerRtt,
  observePeerWait,
  relaxPeerPace,
  startingDigest,
} from './lobby.mjs';
import { readGrid, seatState } from './seats.mjs';
import { ZERO_INPUT as ZERO } from '../pad.ts';
const hash = 'a'.repeat(64);

for (const count of [2, 4])
  test(count + ' seats need distinct controller checks and the same starting image', () => {
    const room = raceLobby(count);
    room.check(0, true);
    room.check(count + 1, true);
    for (let i = 1; i <= count; i++) {
      assert.ok(!room.ready);
      room.check(i, true);
      room.check(i, true);
    }
    assert.ok(room.ready);
    room.check(2, false);
    assert.ok(!room.ready);
    room.check(2, true);
    assert.ok(room.lock());
    assert.ok(!room.lock());
    assert.ok(!room.ready);
    for (let i = count; i > 1; i--) {
      assert.equal(room.loaded(i, hash), 'waiting');
      assert.equal(room.loaded(i, hash), undefined);
    }
    assert.equal(room.loaded(1, hash), 'go');
    assert.equal(room.loaded(1, hash), undefined);
  });

test('mismatched or missing digests cannot start a room', () => {
  for (const bad of ['b'.repeat(64), '', undefined]) {
    const room = raceLobby(2);
    room.lock();
    room.loaded(1, hash);
    assert.equal(room.loaded(2, bad), 'drift');
    assert.notEqual(room.phase, 'racing');
  }
});

test('a silent tablet caps host progress until a newer acknowledgement arrives', () => {
  const peers = [2, 3, 4].map((n) => ({ ...seatState(n), connected: true, ackFrame: n === 3 ? 60 : 67 }));
  assert.equal(blockingSeat(peers, 67), undefined);
  assert.equal(blockingSeat(peers, 60 + maxLead), 3);
  assert.equal(blockingSeat(peers, 2600), 2);
  peers[1].ackFrame++;
  assert.equal(blockingSeat(peers, 68), undefined);
  peers[1].connected = false;
  assert.equal(blockingSeat(peers, 69), undefined);
  assert.deepEqual(readGrid(ZERO, peers, 69, 0, false), Array(4).fill(ZERO));
});

test('the same neutral RAM cannot admit mixed controller timing into a race', async () => {
  const room = raceLobby(2);
  room.check(1, true);
  room.check(2, true);
  room.lock();
  const instant = await startingDigest(hash, 0);
  assert.equal(await startingDigest(hash), hash);
  assert.notEqual(instant, hash);
  assert.notEqual(instant, await startingDigest('b'.repeat(64), 0));
  assert.equal(room.loaded(1, instant), 'waiting');
  assert.equal(room.loaded(2, await startingDigest(hash, 2)), 'drift');
  assert.equal(room.loaded(2, await startingDigest(hash, 0)), 'go');
  await assert.rejects(startingDigest('bad', 0));
  await assert.rejects(startingDigest(hash, 1));
});

test('startingDigest binds active cheat pack IDs canonically so mismatched cheats fail startup', async () => {
  const withUnlocks = await startingDigest(hash, 0, ['dkr-unlocks']);
  const withoutUnlocks = await startingDigest(hash, 0, []);
  const reordered = await startingDigest(hash, 0, ['b', 'a', 'a']);
  const ordered = await startingDigest(hash, 0, ['a', 'b']);
  assert.notEqual(withUnlocks, withoutUnlocks);
  assert.equal(reordered, ordered);
  const room = raceLobby(2);
  room.lock();
  assert.equal(room.loaded(1, withUnlocks), 'waiting');
  assert.equal(room.loaded(2, withoutUnlocks), 'drift');
  assert.equal(room.loaded(2, withUnlocks), 'go');
});

test('adaptive pacing stays tight on LAN, widens for Wi-Fi RTT and brief jitter, ignores stalls, and relaxes', () => {
  const peer = { ...seatState(2), connected: true, ackFrame: 100 };
  // Low LAN / loopback RTT stays at baseline 8 frames.
  observePeerRtt(peer, 8);
  observePeerRtt(peer, 22);
  assert.equal(peerLeadBudget(peer, true), maxLead);
  assert.equal(blockingSeat([peer], 108, true), 2);

  // Wi-Fi RTT spike widens budget smoothly without exceeding maxAdaptiveLead.
  observePeerRtt(peer, 120);
  const afterSpike = peerLeadBudget(peer, true);
  assert.ok(afterSpike >= 12 && afterSpike <= maxAdaptiveLead);
  assert.equal(blockingSeat([peer], 108, true), undefined);
  // Fixed sync mode strictly enforces 8 frames regardless of RTT.
  assert.equal(peerLeadBudget(peer, false), maxLead);
  assert.equal(blockingSeat([peer], 108, false), 2);

  // Prolonged stalls (>= 200ms) never inflate jitter cushion; brief resolved waits (< 200ms) do with cooldown.
  const jitterPeer = { ...seatState(3), connected: true, ackFrame: 100 };
  observePeerWait(jitterPeer, 650, 1000);
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead);
  observePeerWait(jitterPeer, 25, 2000);
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 1);
  // Within 400ms cooldown, another micro-wait does not double-bump.
  observePeerWait(jitterPeer, 20, 2200);
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 1);
  observePeerWait(jitterPeer, 20, 2600);
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 2);

  // Calm play relaxes jitter cushion back toward baseline after hold + decay windows.
  relaxPeerPace(jitterPeer, 102, 10000, true); // < 12s since lastWaitAt (2600)
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 2);
  relaxPeerPace(jitterPeer, 102, 15000, true); // >= 12s since lastWaitAt, starts calm window
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 2);
  relaxPeerPace(jitterPeer, 102, 25000, true); // >= 10s calm decays 1 frame
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead + 1);
  relaxPeerPace(jitterPeer, 102, 35000, true); // another 10s calm decays to baseline
  assert.equal(peerLeadBudget(jitterPeer, true), maxLead);

  // Extreme RTT + jitter stays bounded by maxAdaptiveLead.
  observePeerRtt(jitterPeer, 400);
  for (let i = 0; i < 10; i++) observePeerWait(jitterPeer, 30, 40000 + i * 500);
  assert.equal(peerLeadBudget(jitterPeer, true), maxAdaptiveLead);
});

test('partial-human 4-player lobby locks with only occupied human seats when bots fill spare ports', () => {
  const room = raceLobby(4);
  room.check(1, true);
  room.check(2, true);
  assert.equal(room.ready, false);
  assert.equal(room.lock([2, 3]), false); // Host seat 1 is mandatory.
  assert.equal(room.lock([1, 2]), true);
  assert.deepEqual(room.expected(), [1, 2]);
  const digest = 'a'.repeat(64);
  assert.equal(room.loaded(3, digest), undefined); // Bot seat cannot submit a digest.
  assert.equal(room.loaded(1, digest), 'waiting');
  assert.equal(room.loaded(2, 'b'.repeat(64)), 'drift');
  assert.equal(room.loaded(2, digest), 'go');
  assert.equal(room.phase, 'racing');
});

test('raceLobby rejects uppercase/malformed hex digests and handles >30 player fallback cleanly', () => {
  const room = raceLobby(2);
  room.lock();
  assert.equal(room.loaded(1, 'A'.repeat(64)), 'drift');
  assert.equal(room.loaded(1, 'a'.repeat(63)), 'drift');
  assert.equal(room.loaded(1, 'a'.repeat(65)), 'drift');
  assert.equal(room.loaded(1, hash), 'waiting');
  assert.equal(room.loaded(1, 'b'.repeat(64)), undefined); // already loaded seat ignored

  // Fallback path when players > 30 (outside 32-bit loadedMask range)
  const big = raceLobby(32);
  assert.equal(big.lock([1, 32]), true);
  assert.equal(big.loaded(1, hash), 'waiting');
  assert.equal(big.loaded(32, 'b'.repeat(64)), 'drift');
  assert.equal(big.loaded(32, hash), 'go');
  assert.equal(big.phase, 'racing');
});

test('blockingSeat supports non-array iterables such as Set and Map.values()', () => {
  const peerList = [2, 3, 4].map((n) => ({ ...seatState(n), connected: true, ackFrame: n === 3 ? 60 : 67 }));
  assert.equal(blockingSeat(new Set(peerList), 67), undefined);
  assert.equal(blockingSeat(new Set(peerList), 60 + maxLead), 3);
  const peerMap = new Map(peerList.map((p) => [p.number, p]));
  assert.equal(blockingSeat(peerMap.values(), 67), undefined);
  assert.equal(blockingSeat(peerMap.values(), 60 + maxLead), 3);
});

test('MaskRaceLobby handles 30-seat boundary, checked() listing, and drift after first valid digest', () => {
  const room30 = raceLobby(30);
  room30.check(1, true);
  room30.check(30, true);
  room30.check(30, true);
  assert.deepEqual(room30.checked(), [1, 30]);
  assert.equal(room30.ready, false);
  assert.equal(room30.lock([1, 30, 30, 31]), true);
  assert.deepEqual(room30.expected(), [1, 30]);
  assert.equal(room30.loaded(1, hash), 'waiting');
  assert.equal(room30.loaded(30, 'not-hex'), 'drift');
  assert.equal(room30.loaded(30, hash), 'go');
  assert.equal(room30.phase, 'racing');
});

test('raceLobby rejects malformed seats without throwing, preserves insertion order, and supports detached methods', () => {
  const lobby = raceLobby(4);
  const { check, lock, loaded, checked, expected } = lobby;

  // Malformed seat inputs must be ignored cleanly, never throw via bitwise coercion.
  check({ toString: null }, true);
  assert.equal(lock([1, { toString: null }]), true);
  const lobbyBad = raceLobby(4);
  lobbyBad.check({ toString: null }, true);
  assert.deepEqual(lobbyBad.checked(), []);
  assert.equal(lobbyBad.lock([{ toString: null }]), false);
  assert.equal(lobbyBad.lock([4, 1, { toString: null }]), true);
  assert.deepEqual(lobbyBad.expected(), [4, 1]);
  assert.equal(lobbyBad.loaded({ toString: null }, hash), undefined);

  // Exact insertion order preservation for checked() and expected(), using detached methods.
  const ordered = raceLobby(4);
  const { check: oCheck, lock: oLock, loaded: oLoaded, checked: oChecked, expected: oExpected } = ordered;
  oCheck(4, true);
  oCheck(1, true);
  oCheck(3, true);
  assert.deepEqual(oChecked(), [4, 1, 3]);
  oCheck(4, false);
  oCheck(4, true);
  assert.deepEqual(oChecked(), [1, 3, 4]);
  assert.equal(oLock([4, 1]), true);
  assert.deepEqual(oExpected(), [4, 1]);
  assert.equal(oLoaded(4, hash), 'waiting');
  assert.equal(oLoaded(1, hash), 'go');
  assert.equal(ordered.phase, 'racing');

  // Detached methods on first lobby remain valid.
  assert.equal(loaded(1, hash), 'go');
  assert.equal(checked().length, 0);
  assert.deepEqual(expected(), [1]);
});
