import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createCall } from './call.mjs';

const track = (kind) => ({
  kind,
  readyState: 'live',
  enabled: true,
  stop() {
    this.readyState = 'ended';
  },
});
class Stream {
  constructor(tracks = []) {
    this.tracks = tracks;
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
  addTrack(t) {
    this.tracks.push(t);
  }
}
const devices = () => new Stream([track('video'), track('audio')]);
const stopped = (stream) => stream.getTracks().every((t) => t.readyState === 'ended');
const video = () => ({
  srcObject: null,
  async play() {
    if (this.blocked) throw Error('Blocked');
  },
});
const sdp = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\nm=audio 9 UDP/TLS/RTP/SAVPF 97\r\n';

function room(t) {
  const peers = [],
    captures = [],
    messages = [];
  const media = {
    async getUserMedia() {
      const stream = devices();
      captures.push(stream);
      return stream;
    },
  };
  class Peer {
    iceGatheringState = 'complete';
    constructor() {
      peers.push(this);
    }
    addTrack() {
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
      for (const t of devices().getTracks()) this.ontrack({ track: t });
      if (description.type === 'answer') this.state('connected');
    }
    async getStats() {
      return [
        { type: 'inbound-rtp', kind: 'audio', totalSamplesReceived: 48000, trackIdentifier: 'secret' },
        { type: 'inbound-rtp', kind: 'video', framesDecoded: 12, framesDropped: 1 },
        { type: 'local-candidate', address: 'secret' },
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
  Object.assign(globalThis, { RTCPeerConnection: Peer, MediaStream: Stream });
  Object.assign(navigator, { mediaDevices: media });
  function side(guest) {
    const who = { local: video(), remote: video() };
    who.call = createCall({
      guest,
      localVideo: who.local,
      remoteVideo: who.remote,
      onState: (state) => {
        who.state = state;
      },
      send(payload) {
        messages.push(payload);
        if (who.blocked) return false;
        queueMicrotask(() => (guest ? host : visitor).call.receive(payload));
        return true;
      },
    });
    return who;
  }
  const host = side(false),
    visitor = side(true);
  const start = async () => {
    await Promise.all([host.call.join(), visitor.call.join()]);
    await tick();
    for (const who of [host, visitor]) assert.equal(who.state.phase, 'live');
  };
  t.after(() => {
    host.call.close();
    visitor.call.close();
    delete navigator.mediaDevices;
    delete globalThis.MediaStream;
    delete globalThis.RTCPeerConnection;
  });
  return { host, visitor, peers, captures, messages, media, start };
}

test('preview stays local until both opt in, then mute, playback, leave, retry and unpair work', async (t) => {
  const { host, visitor, captures, peers, start, messages } = room(t);
  await host.call.join();
  await host.call.join();
  await tick();
  assert.equal(visitor.state.invited, true);
  assert.equal(host.state.phase, 'waiting');
  assert.equal(host.local.muted, true);
  assert.equal(visitor.local.srcObject, null);
  assert.equal(captures.length, 1);
  assert.equal(peers.length, 0);
  assert.deepEqual(
    messages.map((m) => m.kind),
    ['invite', 'ready'],
  );
  visitor.remote.blocked = true;
  await start();
  assert.equal(visitor.state.needsPlay, true);
  visitor.remote.blocked = false;
  await visitor.call.play();
  assert.equal(visitor.state.needsPlay, false);
  assert.equal(visitor.remote.muted, false);
  assert.equal(visitor.remote.srcObject.getTracks().length, 2);
  for (const pc of peers) assert.equal(pc.params.encodings[0].maxFramerate, 10);
  assert.equal(host.call.stats().callVideoFrames, 12);
  assert.equal(host.call.stats().callAudioSamples, 48000);
  assert.ok(!JSON.stringify(host.call.stats()).includes('secret'));
  for (const muted of [true, false]) {
    host.call.mute(muted);
    assert.equal(host.local.srcObject.getAudioTracks()[0].enabled, !muted);
    assert.equal(host.local.srcObject.getVideoTracks()[0].enabled, true);
  }
  const incoming = [host.remote.srcObject, visitor.remote.srcObject];
  visitor.call.leave();
  await tick();
  assert.ok([...captures, ...incoming].every(stopped));
  for (const who of [host, visitor]) {
    assert.equal(who.call.stats().callLive, 0);
    assert.equal(who.call.stats().callVideoFrames, 12);
    assert.equal(who.local.srcObject, null);
    assert.equal(who.remote.srcObject, null);
    assert.equal(who.state.joined, false);
  }
  await start();
  assert.equal(captures.length, 4);
  host.call.close();
  host.call.close();
  await host.call.join();
  await tick();
  assert.equal(captures.length, 4);
  assert.ok(captures.every(stopped));
  assert.ok(peers.every((p) => p.connectionState === 'closed'));
});

test('Leave and unpair discard pending camera requests, even if a new call starts first', async (t) => {
  const { host, visitor, media, start } = room(t);
  const waiting = Promise.withResolvers();
  const get = media.getUserMedia;
  media.getUserMedia = () => waiting.promise;
  const pending = host.call.join();
  host.call.leave();
  media.getUserMedia = get;
  await start();
  const old = devices();
  waiting.resolve(old);
  await pending;
  assert.ok(stopped(old));
  assert.equal(host.state.phase, 'live');
  assert.ok(!stopped(host.local.srcObject));
  visitor.call.leave();
  await tick();
  const late = Promise.withResolvers();
  media.getUserMedia = () => late.promise;
  const second = host.call.join();
  host.call.close();
  const unpaired = devices();
  late.resolve(unpaired);
  await second;
  assert.ok(stopped(unpaired));
  assert.equal(host.state.phase, 'closed');
});

test('denied permission, capture loss and peer disconnect release resources and allow retry', async (t) => {
  const { host, visitor, media, captures, peers, start } = room(t);
  await host.call.join();
  const get = media.getUserMedia;
  media.getUserMedia = async () => {
    throw Error('private device name');
  };
  await visitor.call.join();
  await tick();
  assert.equal(visitor.state.phase, 'error');
  assert.ok(!visitor.state.message.includes('private'));
  assert.ok(captures.every(stopped));
  assert.equal(peers.length, 0);
  media.getUserMedia = get;
  await start();
  host.local.srcObject.getVideoTracks()[0].onended();
  await tick();
  assert.ok(captures.every(stopped));
  await start();
  peers.at(-1).state('disconnected');
  await tick();
  assert.ok(captures.every(stopped));
  assert.equal(host.call.stats().callFaults + visitor.call.stats().callFaults, 3);
});

test('unsolicited, stale and oversized descriptions never grant consent or reach the peer', async (t) => {
  const { visitor, host, captures, peers } = room(t);
  const receive = visitor.call.receive;
  const offer = { kind: 'description', id: 1, to: 1, sdp };
  for (const m of [null, {}, offer, { kind: 'ready', id: 1 }, { kind: 'invite', id: '1' }]) receive(m);
  assert.equal(captures.length, 0);
  await visitor.call.join();
  await tick();
  receive({ kind: 'invite', id: 1 });
  receive({ kind: 'ready', id: 1 });
  for (const m of [
    { ...offer, id: 0 },
    { ...offer, to: 2 },
    { ...offer, sdp: sdp + 'x'.repeat(32768) },
  ])
    receive(m);
  await tick();
  assert.equal(peers.length, 1);
  assert.equal(peers[0].remote, undefined);
  receive({ kind: 'leave', id: 1 });
  assert.ok(captures.every(stopped));
  host.blocked = true;
  await host.call.join();
  assert.equal(host.state.phase, 'error');
  assert.equal(captures.length, 1);
});

test('the slower guest reduces both video streams without touching audio or reopening the call', async (t) => {
  const { host, visitor, peers, start, messages } = room(t);
  await start();
  const before = messages.length;
  for (let i = 0; i < 6; i++) visitor.call.observe({ phase: 'play', steps: 56, p95: 16 }, 1000);
  await tick();
  assert.deepEqual(
    peers.map((pc) => pc.params.encodings[0].maxFramerate),
    [5, 5],
  );
  assert.deepEqual(
    messages.slice(before).map((m) => [m.kind, m.tier]),
    [
      ['quality', 1],
      ['quality', 2],
    ],
  );
  assert.equal(host.call.stats().callTier, 0);
  assert.equal(host.call.stats().callSendTier, 2);
  assert.equal(visitor.call.stats().callTier, 2);
  assert.ok(host.local.srcObject.getAudioTracks()[0].enabled);
  const last = messages.at(-1);
  host.call.receive({ ...last, to: last.to + 1, tier: 0 });
  assert.equal(host.call.stats().callSendTier, 2);
  for (let i = 0; i < 30; i++) visitor.call.observe({ phase: 'play', steps: 60, p95: 6, tickHz: 60, gap: 18 }, 1000);
  await tick();
  assert.deepEqual(
    peers.map((pc) => pc.params.encodings[0].maxFramerate),
    [10, 10],
  );
  assert.equal(host.call.stats().callLive, 1);
});

test('media exposes read-only live participants and mute state without retaining tracks after leave', async (t) => {
  const { host, visitor, start } = room(t);
  assert.deepEqual(host.call.media(), { live: false, participants: [] });
  await start();
  const hostMedia = host.call.media();
  assert.equal(hostMedia.live, true);
  assert.equal(hostMedia.split, 'rows');
  assert.deepEqual(
    hostMedia.participants.map((p) => [p.seat, p.local, p.muted, p.video?.kind, p.audio?.kind]),
    [
      [1, true, false, 'video', 'audio'],
      [2, false, false, 'video', 'audio'],
    ],
  );
  host.call.mute(true);
  assert.equal(host.call.media().participants[0].muted, true);
  assert.equal(visitor.call.media().participants[1].local, true);
  host.call.leave();
  await tick();
  assert.deepEqual(host.call.media(), { live: false, participants: [] });
  assert.deepEqual(visitor.call.media(), { live: false, participants: [] });
});

test('NotReadableError on camera falls back to voice-only call instead of failing', async (t) => {
  const { host, visitor } = room(t);
  const original = navigator.mediaDevices.getUserMedia;
  let calls = 0;
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    calls++;
    if (constraints?.video) {
      const err = new Error('Could not start video source');
      err.name = 'NotReadableError';
      throw err;
    }
    return new Stream([track('audio')]);
  };
  await host.call.join();
  navigator.mediaDevices.getUserMedia = original;
  await visitor.call.join();
  await tick();
  assert.equal(calls, 2);
  assert.equal(host.state.phase, 'live');
  assert.match(host.state.message, /voice chat connected/i);
  assert.equal(visitor.state.phase, 'live');
  assert.equal(host.call.localTrack(), null);

  // Even in voice-only mode, a strained device still asks the remote peer to step down outgoing video.
  for (let i = 0; i < 6; i++) host.call.observe({ phase: 'play', steps: 52, p95: 18 }, 1000);
  await tick();
  assert.equal(host.call.stats().callTier, 2);
  assert.equal(visitor.call.stats().callSendTier, 2);
});
