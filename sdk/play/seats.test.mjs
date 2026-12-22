import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputHistory, readGrid, deliverFrames, gridStats, resetSeat, seatState, position } from './seats.mjs';
import { sanitize } from './metrics.mjs';
import { ZERO_INPUT as ZERO } from '../pad.ts';

const pad = (lx) => ({ ...ZERO, buttons: 1, lx });
const grid = () =>
  [4, 2, 3].map((n) => ({
    ...seatState(n),
    channel: { queued: 1 },
    pad: pad(n),
    live: true,
    connected: true,
    lastPad: 0,
  }));
test('order is by N64 port, independent of connection order or stale pads', () => {
  const peers = grid();
  assert.deepEqual(readGrid(pad(1), peers, 99, 299), [1, 2, 3, 4].map(pad));
  peers[2].lastPad = 1;
  assert.deepEqual(readGrid(pad(1), peers, 99, 300), [pad(1), ZERO, pad(3), ZERO]);
  resetSeat(peers[1], false, []);
  const row = readGrid(pad(1), peers, 99, 300);
  assert.equal(row[1].buttons, 1);
  assert.deepEqual(row.slice(2), [pad(3), ZERO]);
  assert.deepEqual(row, readGrid(pad(1), peers, 99, 300));
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => position(4, n)),
    ['top left', 'top right', 'bottom left', 'bottom right'],
  );
});
test('backpressure or a disconnected player stalls only that delivery cursor', () => {
  const [slow, fast, offline] = grid();
  const history = Array.from({ length: 425 }, (_, i) => [i]);
  offline.connected = false;
  slow.channel.send = () => false;
  const writes = [];
  fast.channel.send = (m) => {
    writes.push(m);
    return true;
  };
  for (const p of [slow, fast, offline]) deliverFrames(p, history);
  assert.deepEqual([slow.reader, fast.reader, offline.reader], [0, 400, 0]);
  deliverFrames(fast, history);
  assert.deepEqual(
    writes.map((m) => m.from),
    [0, 100, 200, 300, 400],
  );
  assert.deepEqual(
    writes.flatMap((m) => m.rows),
    history,
  );
  slow.channel.send = ({ from }) => from < 100;
  deliverFrames(slow, history);
  assert.equal(slow.reader, 100);
});
test('drift, checks and queue measurements stay with the right seat across replacements', () => {
  const peers = grid();
  for (const p of peers) {
    resetSeat(p, true, [
      [1, 'a', false],
      [600, 'b', true],
    ]);
    p.compare.record(1, 1, p.number === 3 ? 'wrong' : 'a');
    p.compare.record(1, 600, 'b', true);
    p.live = true;
    p.lastPad = 200;
    p.lead = p.number;
    p.rttMs = p.number * 2;
  }
  const result = sanitize({ phase: 'play', ...gridStats(peers, 210, 600) });
  assert.deepEqual(
    [result.connectedSeats, result.compared, result.fullChecks, result.mismatches, result.firstMismatch],
    [4, 3, 3, 1, 1],
  );
  assert.equal(result.p3FirstMismatch, 1);
  assert.equal(result.p2FirstMismatch, undefined);
  assert.equal(result.p4RttMs, 8);
  assert.equal(result.p3Ram, 1);
  resetSeat(peers[2], false, []);
  const next = gridStats(peers, 220, 620);
  assert.equal(next.connectedSeats, 3);
  assert.equal(next.fullChecks, 2);
  assert.equal(next.firstMismatch, undefined);
  assert.equal(next.p3Live, 0);
  assert.equal(next.p2Live, 1);
});

test('compact frames preserve both sticks and reject incomplete or invalid axes', async () => {
  const { pack, unpack, valid } = await import('./seats.mjs');
  for (const input of [ZERO, pad(-42), { ...pad(0), cx: 83, cy: -83 }, { ...pad(7), cy: 1 }]) {
    const row = pack(input);
    assert.equal(valid(row), true);
    assert.deepEqual(unpack(row), input);
    assert.equal(row.length, input.cx || input.cy ? 5 : 3);
  }
  for (const row of [null, [1, 2], [1, 0, 0, 0], [1, 0, 0, -84, 0], [1, 0, 0, 0, 0.5], [65536, 0, 0], [1, '1', 0]])
    assert.equal(valid(row), false);
});

test('locked room frees a ten-minute tape without skipping the slow reader or guest backlog', () => {
  const host = inputHistory(),
    guest = inputHistory();
  const peers = grid();
  const [slow, fast, gone] = peers;
  gone.connected = false;
  fast.channel.send = () => true;
  for (let f = 0; f < 36000; f++) {
    host.push([f]);
    slow.channel.send = ({ from, rows }) => {
      if (f % 8 !== 7) return false;
      assert.equal(from, guest.length);
      guest.push(...rows);
      return true;
    };
    for (const peer of peers) deliverFrames(peer, host);
    host.release(f + 1, peers);
    if (f >= 8) {
      assert.equal(guest.at(f - 8)[0], f - 8);
      guest.release(f - 7);
    }
    assert.ok(host.retained < 68 && guest.retained < 68);
  }
  assert.equal(guest.length, 36000);
  assert.equal(guest.at(35999)[0], 35999);
  assert.throws(() => host.slice(0, 1), /behind/);
});

test('brief guest button tap latched between host ticks is delivered for exactly one frame', () => {
  const peer = seatState(2);
  peer.connected = peer.live = true;
  peer.lastPad = 100;
  // Tap arrives and releases before the host samples the tick.
  peer.pad = { ...ZERO, buttons: 1 };
  peer.latchedButtons |= 1;
  peer.pad = ZERO;
  const first = readGrid(ZERO, [peer], 10, 110, false);
  assert.equal(first[1].buttons, 1);
  assert.equal(peer.latchedButtons, 0);
  const second = readGrid(ZERO, [peer], 11, 126, false);
  assert.equal(second[1].buttons, 0);
});

test('optional frame metadata follows the accepted batch on retry and cannot replace controller rows', () => {
  const peer = { connected: true, reader: 0, channel: { send: (m) => sent.push(m) > 1 } };
  const sent = [];
  const history = Array.from({ length: 102 }, (_, i) => [i]);
  const metadata = (from, end) => ({ range: [from, end], rows: [], type: 'other' });
  deliverFrames(peer, history, metadata);
  assert.equal(peer.reader, 0);
  deliverFrames(peer, history, metadata);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent.map((m) => m.range), [[0, 100], [0, 100], [100, 102]]);
  assert.equal(sent[2].type, 'frames');
  assert.deepEqual(sent.flatMap((m, i) => i ? m.rows : []), history);
  assert.equal(peer.reader, 102);
});
