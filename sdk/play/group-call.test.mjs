import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { createGroupCall } from './group-call.mjs';

class Stream {
  constructor(tracks = []) {
    this.tracks = tracks;
  }
  addTrack(track) {
    this.tracks.push(track);
  }
  getTracks() {
    return this.tracks;
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
}
const fresh = () =>
  new Stream(
    ['audio', 'video'].map((kind) => ({
      kind,
      enabled: true,
      readyState: 'live',
      stop() {
        this.readyState = 'ended';
      },
    })),
  );
const stopped = (stream) => stream.getTracks().every((t) => t.readyState === 'ended');
const video = () => ({
  srcObject: null,
  parentElement: { hidden: false },
  async play() {
    if (this.blocked) throw Error();
  },
});
const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 97\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';

function room(t) {
  const peers = [],
    people = [],
    devices = [],
    messages = [];
  class Peer {
    iceGatheringState = 'complete';
    constructor() {
      peers.push(this);
    }
    addTrack(track, stream) {
      this.local = stream;
      return {
        getParameters: () => ({ encodings: [{}] }),
        setParameters: (p) => {
          this.params = p;
        },
      };
    }
    async setLocalDescription() {
      this.localDescription = { sdp };
      if (this.remote) this.state('connected');
    }
    async setRemoteDescription(description) {
      this.remote = description;
      for (const track of fresh().getTracks()) this.ontrack({ track });
      if (description.type === 'answer') this.state('connected');
    }
    async getStats() {
      return [
        { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: 16000, trackIdentifier: 'secret' },
        { type: 'inbound-rtp', kind: 'video', framesDecoded: 10, framesDropped: 1 },
        { type: 'candidate-pair', address: 'secret' },
      ];
    }
    state(name) {
      this.connectionState = name;
      this.onconnectionstatechange();
    }
    close() {
      this.state('closed');
    }
  }
  const media = {
    async getUserMedia() {
      const stream = fresh();
      devices.push(stream);
      return stream;
    },
  };
  Object.assign(navigator, { mediaDevices: media });
  Object.assign(globalThis, { RTCPeerConnection: Peer, MediaStream: Stream });
  const seats = [1, 2, 3, 4];
  for (const seat of seats) {
    const others = seats.filter((n) => n !== seat);
    const person = { seat, localVideo: video(), remoteVideos: new Map(others.map((n) => [n, video()])) };
    person.call = createGroupCall({
      ...person,
      onState(state) {
        person.state = state;
      },
      send(target, payload) {
        messages.push([seat, target, payload]);
        if (person.blocked) return false;
        queueMicrotask(() => people[target - 1].call.receive(seat, payload));
        return true;
      },
    });
    person.call.setPeers(others);
    people.push(person);
  }
  t.after(() => {
    for (const p of people) p.call.close();
    delete navigator.mediaDevices;
    delete globalThis.MediaStream;
    delete globalThis.RTCPeerConnection;
  });
  return { people, devices, peers, messages, media };
}

test('four individual opt-ins, six direct pairs, one shared capture per player, mute and playback retry', async (t) => {
  const { people, peers, messages, devices } = room(t);
  const [a, b, c, d] = people;
  await a.call.join();
  await tick();
  assert.equal(devices.length, 1);
  assert.equal(peers.length, 0);
  assert.equal(b.state.invited, true);
  assert.equal(b.localVideo.srcObject, null);
  b.remoteVideos.get(1).blocked = true;
  await Promise.all([b.call.join(), c.call.join(), d.call.join()]);
  await tick();
  assert.equal(b.state.needsPlay, true);
  b.remoteVideos.get(1).blocked = false;
  await b.call.play();
  assert.equal(b.state.needsPlay, false);
  assert.equal(peers.length, 12);
  assert.equal(messages.filter(([, , p]) => p.kind === 'description').length, 12);
  assert.equal(devices.length, 4);
  for (const p of people) {
    assert.equal(p.call.stats().callPeers, 3);
    assert.equal(p.call.stats().callVideoFrames, 30);
    assert.equal(p.call.stats().callAudioSamples, 48000);
    assert.ok(!JSON.stringify(p.call.stats()).includes('secret'));
    assert.equal(peers.filter((pc) => pc.local === p.localVideo.srcObject).length, 3);
    assert.equal(p.localVideo.muted, true);
    for (const v of p.remoteVideos.values()) {
      assert.equal(v.parentElement.hidden, false);
      assert.equal(v.srcObject.getTracks().length, 2);
      assert.equal(v.muted, false);
    }
  }
  for (const muted of [true, false]) {
    b.call.mute(muted);
    assert.equal(b.localVideo.srcObject.getAudioTracks()[0].enabled, !muted);
    assert.equal(b.call.stats().callMuted, Number(muted));
    assert.equal(c.localVideo.srcObject.getAudioTracks()[0].enabled, true);
  }
});

test('leaving and rejoining preserve the other pairs and the last departure turns off remaining capture', async (t) => {
  const { people, devices } = room(t);
  const [a, b, c, d] = people;
  for (const person of people) await person.call.join();
  await tick();
  const previous = d.localVideo.srcObject;
  d.call.leave();
  await tick();
  assert.ok(stopped(previous));
  for (const p of [a, b, c]) {
    assert.equal(p.call.stats().callPeers, 2);
    assert.equal(p.remoteVideos.get(4).parentElement.hidden, true);
    assert.equal(p.remoteVideos.get(4).srcObject, null);
  }
  await d.call.join();
  await tick();
  for (const p of people) assert.equal(p.call.stats().callPeers, 3);
  assert.equal(devices.length, 5);
  assert.equal(a.call.stats().callVideoFrames, 40);
  a.call.leave();
  b.call.leave();
  c.call.leave();
  await tick();
  assert.ok(devices.every(stopped));
  for (const p of people) assert.equal(p.state.joined, false);
});

test('roster changes restrict incoming messages and retire pending grants on unpair or close', async (t) => {
  const { people, media, peers } = room(t);
  const [a, b] = people;
  a.call.setPeers([1, 2, 2, 42]);
  a.call.receive(3, { kind: 'ready', id: 1 });
  assert.equal(a.state.invited, false);
  await a.call.join();
  await tick();
  assert.equal(peers.length, 0);
  await b.call.join();
  await tick();
  assert.equal(a.call.stats().callPeers, 1);
  const local = a.localVideo.srcObject;
  a.call.setPeers([3, 4]);
  await tick();
  assert.ok(stopped(local));
  assert.equal(a.call.stats().callPeers, 0);
  for (const cancel of [() => a.call.setPeers([]), () => a.call.close()]) {
    const pending = Promise.withResolvers();
    media.getUserMedia = () => pending.promise;
    a.call.setPeers([2]);
    const join = a.call.join();
    cancel();
    const late = fresh();
    pending.resolve(late);
    await join;
    assert.ok(stopped(late));
    assert.equal(a.localVideo.srcObject, null);
  }
});

test('one broken link leaves all other pairs live, and a local device failure stops its own capture', async (t) => {
  const { people, peers } = room(t);
  await Promise.all(people.map((p) => p.call.join()));
  await tick();
  peers[0].state('failed');
  await tick();
  assert.deepEqual(people.map((p) => p.call.stats().callPeers).sort(), [2, 2, 3, 3]);
  assert.equal(
    people.reduce((n, p) => n + p.call.stats().callFaults, 0),
    1,
  );
  const [a] = people;
  const local = a.localVideo.srcObject;
  local.getVideoTracks()[0].onended();
  await tick();
  assert.ok(stopped(local));
  assert.equal(a.state.phase, 'error');
  for (const p of people.slice(1)) assert.equal(p.state.phase, 'live');
});

test('reject stale or malformed descriptions, denied permissions and blocked signaling without leaking tracks', async (t) => {
  const { people, media, peers, devices } = room(t);
  const [a, b] = people;
  await b.call.join();
  b.call.receive(1, { kind: 'ready', id: 1 });
  const offer = { kind: 'description', id: 1, to: 1, sdp };
  for (const m of [
    null,
    {},
    { ...offer, id: 0 },
    { ...offer, to: 9 },
    { ...offer, sdp: sdp + 'x'.repeat(32768) },
    { ...offer, sdp: sdp + 'm=application 1\r\n' },
  ])
    b.call.receive(1, m);
  await tick();
  assert.equal(peers.length, 1);
  assert.equal(peers[0].remote, undefined);
  b.call.receive(1, { kind: 'leave', id: 1 });
  b.call.receive(1, { kind: 'ready', id: 1 });
  assert.equal(b.state.invited, false);
  await tick();
  a.blocked = true;
  await a.call.join();
  assert.equal(a.state.phase, 'error');
  assert.ok(devices.every(stopped));
  media.getUserMedia = async () => {
    throw Error('secret');
  };
  await b.call.join();
  assert.equal(b.state.phase, 'error');
  assert.ok(!b.state.message.includes('secret'));
});

test('roster growth and duplicate announcements never reopen a healthy link or activate a bystander', async (t) => {
  const { people, peers, devices } = room(t);
  const [a, b, c, d] = people;
  a.call.setPeers([2]);
  b.call.setPeers([1]);
  c.call.setPeers([]);
  d.call.setPeers([]);
  await Promise.all([a.call.join(), b.call.join()]);
  await tick();
  assert.equal(peers.length, 2);
  const original = a.remoteVideos.get(2).srcObject;
  a.call.receive(2, { kind: 'ready', id: 1 });
  a.call.receive(2, { kind: 'ready', id: 2 });
  for (const person of people) person.call.setPeers([1, 2, 3, 4]);
  await tick();
  assert.equal(devices.length, 2);
  assert.equal(peers.length, 2);
  await c.call.join();
  await tick();
  assert.equal(peers.length, 6);
  assert.equal(devices.length, 3);
  assert.equal(d.localVideo.srcObject, null);
  assert.equal(a.remoteVideos.get(2).srcObject, original);
  assert.equal(a.call.stats().callPeers, 2);
});
test('one slow player reduces only six directed streams, without renegotiating or reducing the other six', async (t) => {
  const { people, peers, messages } = room(t);
  await Promise.all(people.map((p) => p.call.join()));
  await tick();
  const before = messages.length;
  for (let i = 0; i < 6; i++) people[1].call.observe({ phase: 'play', steps: 52, p95: 17 }, 1000);
  await tick();
  const outgoing = people.map((p) =>
    peers
      .filter((pc) => pc.local === p.localVideo.srcObject)
      .map((pc) => pc.params.encodings[0].maxFramerate)
      .sort((a, b) => a - b),
  );
  assert.deepEqual(outgoing, [
    [5, 10, 10],
    [5, 5, 5],
    [5, 10, 10],
    [5, 10, 10],
  ]);
  assert.equal(messages.slice(before).length, 6);
  assert.ok(messages.slice(before).every(([, , m]) => m.kind === 'quality'));
  assert.ok(people.every((p) => p.call.stats().callPeers === 3));
  people[1].call.leave();
  await tick();
  assert.equal(people[0].call.stats().callSendTier, 0);
});

test('media lists live local and remote participants sorted by seat and updates on mute or departure', async (t) => {
  const { people } = room(t);
  const [a, b, c] = people;
  assert.deepEqual(a.call.media(), { live: false, participants: [] });
  await Promise.all([a.call.join(), b.call.join(), c.call.join()]);
  await tick();
  const before = b.call.media();
  assert.equal(before.live, true);
  assert.equal(before.split, 'quad');
  assert.deepEqual(
    before.participants.map((p) => [p.seat, p.local, p.muted, p.video?.kind, p.audio?.kind]),
    [
      [1, false, false, 'video', 'audio'],
      [2, true, false, 'video', 'audio'],
      [3, false, false, 'video', 'audio'],
    ],
  );
  b.call.mute(true);
  assert.equal(b.call.media().participants[1].muted, true);
  c.call.leave();
  await tick();
  assert.deepEqual(
    b.call.media().participants.map((p) => p.seat),
    [1, 2],
  );
  b.call.leave();
  await tick();
  assert.deepEqual(b.call.media(), { live: false, participants: [] });
});

test('single-pass Map RTCStatsReport sampling tracks direct/relay routes and inbound deltas cleanly', async (t) => {
  const { people, peers } = room(t);
  const origGetStats = peers;
  await Promise.all(people.map((p) => p.call.join()));
  await tick();
  // Swap getStats on seat 1's peer connections to return real Map-shaped RTCStatsReports
  // with mixed direct and TURN relay routes + inbound drop counters.
  const seat1Peers = origGetStats.filter((pc) => pc.local === people[0].localVideo.srcObject);
  assert.equal(seat1Peers.length, 3);
  seat1Peers.forEach((pc, idx) => {
    pc.getStats = async () =>
      new Map([
        ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
        [
          'p',
          {
            type: 'candidate-pair',
            id: 'p',
            localCandidateId: 'l',
            remoteCandidateId: 'r',
            state: 'succeeded',
            nominated: true,
            currentRoundTripTime: idx === 0 ? 0.16 : 0.02,
          },
        ],
        ['l', { candidateType: idx === 0 ? 'relay' : 'host' }],
        ['r', { candidateType: 'srflx' }],
        ['out', { type: 'outbound-rtp', kind: 'video', timestamp: 2000, framesEncoded: 10, bytesSent: 9000, frameHeight: 180 }],
        ['inv', { type: 'inbound-rtp', kind: 'video', framesDecoded: 25, framesDropped: 4, freezeCount: 1 }],
        ['ina', { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: 32000, concealedSamples: 120 }],
      ]);
  });
  // Trigger one scheduled sample by re-joining seat 4 or waiting? Keep fast: test via direct sampleCallReport.
  const { sampleCallReport } = await import('./camera.mjs');
  const seenRoutes = [];
  let drops = 0;
  for (const pc of seat1Peers) {
    const rep = await pc.getStats();
    const route = sampleCallReport(
      rep,
      null,
      (row) => {
        drops += row.framesDropped;
      },
      () => {},
    );
    seenRoutes.push(route);
  }
  assert.deepEqual(seenRoutes, ['relay', 'direct', 'direct']);
  assert.equal(drops, 12);
});

test('delayed or rejected getStats after detach/rejoin on same seat never pollutes replacement peer, healthy peers, or mute', async (t) => {
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const { people, peers, devices } = room(t);
  const [a, b, c] = people;
  a.call.setPeers([2, 3]);
  b.call.setPeers([1, 3]);
  c.call.setPeers([1, 2]);

  // Intercept RTCPeerConnection.prototype.getStats using per-PC queues controlled by promises.
  const pcQueues = new WeakMap();
  const origProto = globalThis.RTCPeerConnection.prototype;
  const origGetStats = origProto.getStats;
  origProto.getStats = function () {
    const d = deferred();
    if (!pcQueues.has(this)) pcQueues.set(this, []);
    pcQueues.get(this).push(d);
    return d.promise;
  };
  t.after(() => {
    origProto.getStats = origGetStats;
  });

  await Promise.all([a.call.join(), b.call.join(), c.call.join()]);
  await tick();

  // Identify seat 1's outgoing PCs to seat 2 and seat 3 (in peer creation order on seat 1).
  const seat1Pcs = peers.filter((pc) => pc.local === a.localVideo.srcObject);
  assert.equal(seat1Pcs.length, 2);
  const [pcTo2Old, pcTo3] = seat1Pcs;
  assert.equal(pcQueues.get(pcTo2Old).length, 1);
  assert.equal(pcQueues.get(pcTo3).length, 1);

  // Resolve healthy peer 3 cleanly with direct stats + raw candidate IP that must never leak.
  pcQueues.get(pcTo3)[0].resolve(
    new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.02 }],
      ['l', { candidateType: 'host', address: '10.9.9.9-secret' }],
      ['r', { candidateType: 'srflx', address: '10.8.8.8-secret' }],
      ['inv', { type: 'inbound-rtp', kind: 'video', framesDecoded: 120, framesDropped: 1, freezeCount: 0 }],
    ]),
  );
  await tick();
  a.call.mute(true);

  // Seat 2 leaves and rejoins the SAME seat while pcTo2Old's getStats is still pending!
  b.call.leave();
  await tick();
  await b.call.join();
  await tick();
  const pcTo2New = peers.filter((pc) => pc.local === a.localVideo.srcObject && pc !== pcTo2Old && pc !== pcTo3)[0];
  assert.ok(pcTo2New);

  // Now settle the STALE pcTo2Old getStats with TURN relay + bogus counters: must be ignored completely!
  pcQueues.get(pcTo2Old)[0].resolve(
    new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.9 }],
      ['l', { candidateType: 'relay', address: '10.7.7.7-secret' }],
      ['r', { candidateType: 'srflx' }],
      ['inv', { type: 'inbound-rtp', kind: 'video', framesDecoded: 99999, framesDropped: 888, freezeCount: 77 }],
    ]),
  );
  // Reject pcTo2New's first getStats: must not break seat 1 or affect healthy seat 3!
  pcQueues.get(pcTo2New)[0].reject(new Error('transient stats error'));
  await tick();

  const st = a.call.stats();
  assert.equal(st.callVideoFrames, 120, 'stale detached peer stats must not pollute counters');
  assert.equal(st.callRelay, 0, 'stale detached relay route must not pollute replacement peer');
  assert.equal(st.callMuted, 1, 'local mute state must survive peer leave/rejoin');
  assert.ok(!JSON.stringify(st).includes('secret'), 'raw candidate addresses must never leak into stats');

  for (const p of [a, b, c]) p.call.close();
  await tick();
  assert.ok(devices.every(stopped), 'all captured media tracks must stop on close');
});

test('setPeers synchronizes peerList before synchronous announce signaling runs', async (t) => {
  const { people, devices } = room(t);
  const [a, b] = people;
  // Initially only seat 2 is in the room with seat 1.
  a.call.setPeers([2]);
  b.call.setPeers([1]);
  await Promise.all([a.call.join(), b.call.join()]);
  await tick();

  // Create a fresh call whose send() synchronously echoes peer 3's ready message back during setPeers([2, 3]).
  const seenPhases = [];
  let hostCall;
  const remoteVideos = new Map([
    [2, { parentElement: { hidden: false }, play: async () => {} }],
    [3, { parentElement: { hidden: false }, play: async () => {} }],
  ]);
  const { createGroupCall } = await import('./group-call.mjs');
  hostCall = createGroupCall({
    seat: 1,
    send(to, payload) {
      if (to === 3 && payload.kind === 'ready') {
        // Synchronously deliver peer 3's ready while setPeers([3]) is still running!
        // If peerList were still empty (stale), refresh() inside receive() would leave() the call!
        hostCall.receive(3, { kind: 'ready', id: 1 });
      }
      return true;
    },
    localVideo: { play: async () => {} },
    remoteVideos,
    onState: (s) => seenPhases.push(s.phase),
  });
  hostCall.setPeers([2]);
  await hostCall.join();
  // Now replace peers [2] -> [3]: peerList MUST already include 3 before announce(3) fires.
  hostCall.setPeers([3]);
  assert.equal(hostCall.media().live || seenPhases[seenPhases.length - 1] !== 'idle', true);
  assert.equal(seenPhases.includes('connecting'), true);
  hostCall.close();
  for (const p of people) p.call.close();
  await tick();
  assert.ok(devices.every(stopped));
});
