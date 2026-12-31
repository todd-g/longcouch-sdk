import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { videoBudget, cameraControl, captureErrorMessage, watchRemoteVideo } from './camera.mjs';
import { sanitize } from './metrics.mjs';
const fast = { phase: 'play', steps: 60, tickHz: 60, p95: 7, p50: 5, overBudget: 0, gap: 18 };
const slow = { ...fast, p95: 15 };
function observe(camera, s, n) {
  for (let i = 0; i < n; i++) camera.observe(s, 1000);
}
test('waits for sustained local pressure and restores quality slowly, ignoring peer stalls and interruptions', () => {
  const changes = [];
  const policy = videoBudget((n) => changes.push(n));
  for (const s of [{ phase: 'lobby' }, { phase: 'pause' }, { hidden: 1 }, { steps: 1 }]) {
    observe(policy, slow, 2);
    observe(policy, { ...slow, ...s }, 4);
  }
  observe(policy, { ...fast, tickHz: 30, gap: 300 }, 6);
  observe(policy, slow, 2);
  policy.observe(slow, 3500);
  assert.deepEqual(changes, []);
  observe(policy, slow, 9);
  assert.deepEqual(changes, [1, 2]);
  observe(policy, fast, 14);
  observe(policy, slow, 1);
  observe(policy, fast, 14);
  assert.deepEqual(changes, [1, 2]);
  observe(policy, fast, 17);
  assert.deepEqual(changes, [1, 2, 1, 0]);
});
test('dropped clip frames only count when new and accompanied by scheduling delays', () => {
  const camera = videoBudget(() => {});
  observe(camera, { ...fast, clipActive: 1, clipDropped: 40, gap: 50 }, 10);
  assert.equal(camera.stats().callTier, 0);
  for (let i = 1; i <= 3; i++) camera.observe({ ...fast, clipActive: 1, clipDropped: 40 + i, gap: 40 }, 1000);
  assert.equal(camera.stats().callTier, 1);
});
function sender() {
  const caps = [];
  return {
    caps,
    getParameters: () => ({ encodings: [{}] }),
    async setParameters(p) {
      caps.push(p.encodings[0]);
    },
  };
}
test('receiver limit is per link, cannot raise a local limit or change capture, and ignores invalid levels', async () => {
  const requests = [],
    rates = [];
  const a = sender(),
    b = sender();
  const camera = cameraControl(
    { getSettings: () => ({ height: 720 }), applyConstraints: (c) => rates.push(c.frameRate.ideal) },
    true,
  );
  const one = camera.attach(a, (tier) => requests.push(tier));
  camera.attach(b, (tier) => requests.push(tier));
  for (const n of [2.5, 4, '2', -1, null]) one.limit(n);
  assert.equal(a.caps.length, 1);
  one.limit(3);
  await tick();
  assert.equal(a.caps.at(-1).scaleResolutionDownBy, 10);
  assert.equal(a.caps.at(-1).maxFramerate, 3);
  assert.equal(a.caps.at(-1).maxBitrate, 25000);
  one.limit(2);
  await tick();
  assert.equal(a.caps.at(-1).scaleResolutionDownBy, 8);
  assert.equal(a.caps.at(-1).maxFramerate, 5);
  assert.equal(b.caps.at(-1).maxBitrate, 100000);
  assert.deepEqual(rates, []);
  observe(camera, slow, 3);
  await tick();
  assert.deepEqual(requests, [1, 1]);
  assert.deepEqual(rates, [7]);
  assert.equal(b.caps.at(-1).maxFramerate, 7);
  one.limit(0);
  await tick();
  assert.equal(a.caps.at(-1).maxFramerate, 7);
  one.close();
  observe(camera, slow, 3);
  await tick();
  assert.equal(a.caps.at(-1).maxFramerate, 7);
  assert.deepEqual(requests, [1, 1, 2]);
});
test('serialize changes and keep the last request, even on browser fallback', async () => {
  const camera = cameraControl({});
  const a = sender();
  let release;
  a.setParameters = async (p) => {
    if (p.encodings[0].scaleResolutionDownBy) throw Error();
    a.caps.push(p.encodings[0]);
    if (a.caps.length === 1)
      await new Promise((resolve) => {
        release = resolve;
      });
  };
  const link = camera.attach(a, () => {});
  await tick();
  link.limit(1);
  link.limit(2);
  assert.equal(a.caps.length, 1);
  release();
  await tick();
  assert.deepEqual(
    a.caps.map((c) => c.maxBitrate),
    [150000, 45000],
  );
  assert.equal(camera.stats().callBasicCaps, 1);
  assert.equal(camera.stats().callRateErrors, 0);
});
test('report actual outbound measurements without labels and survive unsupported cameras', async () => {
  const camera = cameraControl({
    applyConstraints() {
      throw Error();
    },
  });
  const link = camera.attach({}, () => {});
  observe(camera, slow, 3);
  await tick();
  const row = { type: 'outbound-rtp', kind: 'video', frameHeight: 90, deviceId: 'private' };
  link.observe([{ ...row, framesEncoded: 9, bytesSent: 1000, timestamp: 1200 }]);
  link.observe([{ ...row, framesEncoded: 14, bytesSent: 3000, timestamp: 2200 }]);
  const s = sanitize({ phase: 'play', ...camera.stats() });
  assert.ok(s.callRateErrors >= 2);
  assert.equal(s.callTxHeight, 90);
  assert.equal(s.callTxFps, 5);
  assert.equal(s.callTxKbps, 16);
  assert.ok(!JSON.stringify(s).includes('private'));
});

test('count persistent rate misses without mistaking the transition interval for a failure', async () => {
  const constraints = [];
  const camera = cameraControl({
    async applyConstraints(c) {
      constraints.push(c.frameRate);
      if (c.frameRate.max) throw Error('fixed rate');
    },
  });
  const link = camera.attach(sender(), () => {});
  observe(camera, slow, 3);
  await tick();
  assert.deepEqual(constraints, [{ ideal: 7, max: 7 }, { ideal: 7 }]);
  const sample = (n, framesEncoded) =>
    link.observe([{ type: 'outbound-rtp', kind: 'video', timestamp: n * 1000, framesEncoded }]);
  sample(0, 0);
  sample(1, 10);
  assert.equal(camera.stats().callOverCap, 0);
  sample(2, 20);
  assert.equal(camera.stats().callOverCap, 1);
  sample(3, 27);
  assert.equal(camera.stats().callOverCap, 0);
  assert.equal(camera.stats().callRateErrors, 0);
});

test('severe sustained local pressure reaches ultra-light tier 3 and recovers even when another peer slows room Hz', () => {
  const changes = [];
  const policy = videoBudget((n) => changes.push(n));
  const severe = { ...fast, p95: 19.5, overBudget: 5, tickHz: 54 };
  observe(policy, severe, 10);
  assert.deepEqual(changes, [1, 2, 3]);
  assert.equal(policy.stats().callTargetFps, 3);
  // A locally idle peer recovers even if another player caps room speed to 53 Hz.
  const peerPaced = { ...fast, tickHz: 53, p95: 8, p50: 5, overBudget: 0, backlog: 0 };
  observe(policy, peerPaced, 10);
  assert.deepEqual(changes, [1, 2, 3, 2]);
  // A single neutral sample pauses recovery instead of erasing accumulated spare time.
  observe(policy, peerPaced, 10);
  observe(policy, { ...peerPaced, p95: 12.2 }, 1);
  observe(policy, peerPaced, 5);
  assert.deepEqual(changes, [1, 2, 3, 2, 1]);
  observe(policy, peerPaced, 15);
  assert.deepEqual(changes, [1, 2, 3, 2, 1, 0]);
});

test('per-link network congestion reduces only the congested peer without changing capture or healthy peers', async () => {
  const rates = [];
  const a = sender(),
    b = sender();
  const camera = cameraControl(
    { getSettings: () => ({ height: 180 }), applyConstraints: (c) => rates.push(c.frameRate.ideal) },
    true,
  );
  const congested = camera.attach(a, () => {});
  const healthy = camera.attach(b, () => {});
  await tick();
  const pushStats = (link, sec, rttSec, reason = 'none') =>
    link.observe([
      { type: 'transport', selectedCandidatePairId: 'pair1' },
      { type: 'candidate-pair', id: 'pair1', state: 'succeeded', nominated: true, currentRoundTripTime: rttSec },
      {
        type: 'outbound-rtp',
        kind: 'video',
        timestamp: sec * 1000,
        framesEncoded: sec * 5,
        bytesSent: sec * 5000,
        frameHeight: 180,
        qualityLimitationReason: reason,
      },
    ]);
  // Prime timestamps on both links.
  pushStats(congested, 0, 0.02);
  pushStats(healthy, 0, 0.02);
  // 3 seconds of high RTT on link A steps only link A down to tier 1, leaving link B and local capture untouched.
  for (let s = 1; s <= 3; s++) {
    pushStats(congested, s, 0.16);
    pushStats(healthy, s, 0.02);
  }
  await tick();
  assert.equal(camera.stats().callTier, 0);
  assert.equal(camera.stats().callNetTier, 1);
  assert.equal(camera.stats().callSendTier, 1);
  assert.equal(a.caps.at(-1).maxFramerate, 7);
  assert.equal(b.caps.at(-1).maxFramerate, 10);
  assert.deepEqual(rates, []);
  // Clear link for 10 seconds restores link A back to tier 0.
  for (let s = 4; s <= 14; s++) pushStats(congested, s, 0.03);
  await tick();
  assert.equal(camera.stats().callNetTier, 0);
  assert.equal(a.caps.at(-1).maxFramerate, 10);
});

test('floorTier starts local capture and sends at the chosen floor and never recovers above it', async () => {
  const requests = [],
    rates = [];
  const a = sender();
  const camera = cameraControl(
    { getSettings: () => ({ height: 180 }), applyConstraints: (c) => rates.push(c.frameRate.ideal) },
    true,
    { floorTier: 2 },
  );
  camera.attach(a, (tier) => requests.push(tier));
  await tick();
  assert.equal(camera.stats().callTier, 2);
  assert.deepEqual(rates, [5]);
  assert.deepEqual(requests, [2]);
  assert.equal(a.caps.at(-1).maxFramerate, 5);
  observe(camera, fast, 30);
  await tick();
  assert.equal(camera.stats().callTier, 2);
});

test('captureErrorMessage distinguishes busy/missing devices from permission denials', () => {
  assert.match(captureErrorMessage({ name: 'NotReadableError' }), /in use or unavailable/i);
  assert.match(captureErrorMessage({ name: 'NotFoundError' }), /no camera or microphone found/i);
  assert.match(captureErrorMessage({ name: 'NotAllowedError' }), /access/i);
});

test('watchRemoteVideo resumes silently paused video and kicks stalled decoders with a cooldown', () => {
  const track = { kind: 'video', readyState: 'live', muted: false };
  const stream = { getVideoTracks: () => [track] };
  let plays = 0;
  let rebinds = 0;
  let currentSrc = stream;
  const vid = {
    paused: false,
    get srcObject() {
      return currentSrc;
    },
    set srcObject(next) {
      if (next === null) rebinds++;
      currentSrc = next;
    },
  };
  const play = () => {
    plays++;
    vid.paused = false;
  };
  const state = {};

  // Silent Safari pause -> immediate play() recovery unless autoplay-blocked.
  vid.paused = true;
  assert.equal(watchRemoteVideo(state, vid, 10, play, true), false);
  assert.equal(plays, 0);
  assert.equal(watchRemoteVideo(state, vid, 10, play, false), true);
  assert.equal(plays, 1);

  // Advancing frames never trigger recovery.
  assert.equal(watchRemoteVideo(state, vid, 10, play, false), false);
  assert.equal(watchRemoteVideo(state, vid, 20, play, false), false);

  // 6 consecutive stalled ticks at framesDecoded === 20 trigger one srcObject rebind + play().
  for (let i = 0; i < 5; i++) assert.equal(watchRemoteVideo(state, vid, 20, play, false), false);
  assert.equal(watchRemoteVideo(state, vid, 20, play, false), true);
  assert.equal(rebinds, 1);
  assert.equal(plays, 2);
  assert.equal(vid.srcObject, stream);

  // Cooldown suppresses repeated kicks even if still stalled.
  for (let i = 0; i < 15; i++) assert.equal(watchRemoteVideo(state, vid, 20, play, false), false);
  assert.equal(rebinds, 1);

  // Muted track never triggers decoder kick.
  track.muted = true;
  for (let i = 0; i < 8; i++) assert.equal(watchRemoteVideo(state, vid, 20, play, false), false);
  assert.equal(rebinds, 1);
});

test('per-peer bandwidth congestion reaches tier 3 under severe loss/RTT, holds through hysteresis, and recovers cleanly', async () => {
  const a = sender(),
    b = sender();
  const camera = cameraControl({ getSettings: () => ({ height: 180 }), applyConstraints: async () => {} }, true);
  const linkA = camera.attach(a, () => {});
  const linkB = camera.attach(b, () => {});
  await tick();

  // Exercise Map-based RTCStatsReport as well as Array order where candidate-pair precedes transport.
  const pushMap = (link, sec, rttSec, reason) =>
    link.observe(
      new Map([
        ['t', { type: 'transport', selectedCandidatePairId: 'p1' }],
        ['p1', { type: 'candidate-pair', id: 'p1', state: 'succeeded', nominated: true, currentRoundTripTime: rttSec }],
        [
          'out',
          {
            type: 'outbound-rtp',
            kind: 'video',
            timestamp: sec * 1000,
            framesEncoded: sec * 5,
            bytesSent: sec * 5000,
            frameHeight: 180,
            qualityLimitationReason: reason,
          },
        ],
      ]),
    );

  // Prime both links
  pushMap(linkA, 0, 0.02, 'none');
  pushMap(linkB, 0, 0.02, 'none');

  // Escalate link A through bandwidth + high RTT: tier 0 -> 1 (3s) -> 2 (6s) -> 3 (11s)
  for (let s = 1; s <= 12; s++) {
    pushMap(linkA, s, 0.24, 'bandwidth');
    pushMap(linkB, s, 0.02, 'none');
  }
  await tick();
  assert.equal(linkA.target, 3);
  assert.equal(linkB.target, 0);
  assert.equal(camera.stats().callNetTier, 3);
  assert.equal(camera.stats().callTier, 0);

  // Neutral zone RTT (100ms, neither congested >=120ms nor clear <85ms) must hold tier without flapping.
  for (let s = 13; s <= 25; s++) pushMap(linkA, s, 0.1, 'none');
  await tick();
  assert.equal(linkA.target, 3);

  // Sustained clear link (<85ms, no bandwidth limit) recovers 1 tier per ~10s back to tier 0.
  for (let s = 26; s <= 56; s++) pushMap(linkA, s, 0.03, 'none');
  await tick();
  assert.equal(linkA.target, 0);
  assert.equal(camera.stats().callNetTier, 0);

  // Array stats with candidate-pair before transport still picks selected transport RTT.
  linkB.observe([
    { type: 'candidate-pair', id: 'other', state: 'succeeded', nominated: true, currentRoundTripTime: 0.01 },
    { type: 'candidate-pair', id: 'sel', state: 'succeeded', nominated: false, currentRoundTripTime: 0.18 },
    { type: 'transport', selectedCandidatePairId: 'sel' },
    { type: 'outbound-rtp', kind: 'video', timestamp: 13000, framesEncoded: 65, bytesSent: 65000, qualityLimitationReason: 'none' },
  ]);
  for (let s = 14; s <= 17; s++) {
    linkB.observe([
      { type: 'candidate-pair', id: 'other', state: 'succeeded', nominated: true, currentRoundTripTime: 0.01 },
      { type: 'candidate-pair', id: 'sel', state: 'succeeded', nominated: false, currentRoundTripTime: 0.18 },
      { type: 'transport', selectedCandidatePairId: 'sel' },
      { type: 'outbound-rtp', kind: 'video', timestamp: s * 1000, framesEncoded: s * 5, bytesSent: s * 5000, qualityLimitationReason: 'none' },
    ]);
  }
  await tick();
  assert.equal(linkB.target, 1);
  linkA.close();
  linkB.close();
});

test('adaptive media policy ignores deadband RTT oscillation and responds to clip-drop pressure with clean recovery', async () => {
  const a = sender();
  const requests = [];
  const camera = cameraControl({ getSettings: () => ({ height: 180 }), applyConstraints: async () => {} }, true);
  const link = camera.attach(a, (tier) => requests.push(tier));
  await tick();

  // Oscillating RTT inside [84ms, 119ms] deadband must not flap netTier.
  for (let s = 1; s <= 30; s++) {
    link.observe(
      new Map([
        ['t', { type: 'transport', selectedCandidatePairId: 'p1' }],
        ['p1', { type: 'candidate-pair', id: 'p1', state: 'succeeded', nominated: true, currentRoundTripTime: s % 2 ? 0.084 : 0.119 }],
        ['out', { type: 'outbound-rtp', kind: 'video', timestamp: s * 1000, framesEncoded: s * 10, bytesSent: s * 12000, frameHeight: 180, qualityLimitationReason: 'none' }],
      ]),
    );
  }
  await tick();
  assert.equal(link.target, 0);
  assert.equal(camera.stats().callNetTier, 0);

  // Clip drop increments + gap>=35ms trigger local tier step-down even when CPU p95 is below 14ms.
  for (let i = 1; i <= 3; i++) {
    camera.observe({ phase: 'play', hidden: false, steps: 60, p50: 10, p95: 12, overBudget: 0, backlog: 0, gap: 40, clipActive: true, clipDropped: i }, 1000);
  }
  await tick();
  assert.equal(camera.stats().callTier, 1);
  assert.equal(link.target, 1);
  assert.equal(requests.at(-1), 1);

  // Neutral zone CPU (p95=12.5) holds tier 1 without flapping.
  for (let i = 0; i < 20; i++) {
    camera.observe({ phase: 'play', hidden: false, steps: 60, p50: 11, p95: 12.5, overBudget: 0, backlog: 0, gap: 16, clipActive: false, clipDropped: 3 }, 1000);
  }
  assert.equal(camera.stats().callTier, 1);

  // Sustained spare headroom (>=14.5s) recovers cleanly back to tier 0.
  for (let i = 0; i < 15; i++) {
    camera.observe({ phase: 'play', hidden: false, steps: 60, p50: 8, p95: 9.5, overBudget: 0, backlog: 0, gap: 16, clipActive: false, clipDropped: 3 }, 1000);
  }
  await tick();
  assert.equal(camera.stats().callTier, 0);
  assert.equal(link.target, 0);
  link.close();
});

test('in-flight setParameters/applyConstraints after close, SSRC counter resets, duplicate/null reports stay consistent', async () => {
  const { sampleCallReport } = await import('./camera.mjs');
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const pendingParams = [];
  const pendingApply = [];
  const track = {
    readyState: 'live',
    getSettings: () => ({ height: 180 }),
    getConstraints: () => ({ width: 240, height: 180 }),
    applyConstraints() {
      const d = deferred();
      pendingApply.push(d);
      return d.promise;
    },
  };
  const makeSlowSender = () => ({
    params: { encodings: [{}] },
    getParameters() {
      return structuredClone(this.params);
    },
    setParameters(p) {
      this.params = structuredClone(p);
      const d = deferred();
      pendingParams.push(d);
      return d.promise;
    },
  });

  const cam = cameraControl(track, true);
  const linkA = cam.attach(makeSlowSender(), () => {});
  const linkB = cam.attach(makeSlowSender(), () => {});

  // Trigger clip pressure while initial setParameters are still in flight.
  for (let i = 1; i <= 3; i++) {
    cam.observe({ phase: 'play', hidden: false, steps: 60, p50: 10, p95: 12, overBudget: 0, backlog: 0, gap: 40, clipActive: true, clipDropped: i }, 1000);
  }
  // Close linkA before its in-flight setParameters rejects -> must NOT mark basic or retry setParameters.
  linkA.close();
  pendingParams[0].reject(new Error('scale unsupported'));
  pendingParams[1].reject(new Error('scale unsupported'));
  pendingApply[0]?.reject(new Error('max frameRate unsupported'));
  await tick();
  for (const d of pendingParams.slice(2)) d.resolve();
  for (const d of pendingApply.slice(1)) d.resolve();
  await tick();
  assert.equal(!!linkA.basic, false);
  assert.equal(!!linkB.basic, true);
  assert.equal(cam.stats().callTier, 1);

  // SSRC/counter reset, duplicate outbound-rtp, and null report clearing stale TX stats.
  sampleCallReport(
    new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, currentRoundTripTime: 0.03, localCandidateId: 'l', remoteCandidateId: 'r' }],
      ['l', { candidateType: 'host' }],
      ['r', { candidateType: 'srflx' }],
      ['o', { type: 'outbound-rtp', kind: 'video', timestamp: 1000, framesEncoded: 100, bytesSent: 50000, frameHeight: 180 }],
    ]),
    linkB,
    () => {},
    () => {},
  );
  sampleCallReport(
    new Map([
      ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
      ['p', { type: 'candidate-pair', id: 'p', state: 'succeeded', nominated: true, currentRoundTripTime: 0.03, localCandidateId: 'l', remoteCandidateId: 'r' }],
      ['l', { candidateType: 'host' }],
      ['r', { candidateType: 'srflx' }],
      ['o', { type: 'outbound-rtp', kind: 'video', timestamp: 2000, framesEncoded: 10, bytesSent: 4000, frameHeight: 144 }],
    ]),
    linkB,
    () => {},
    () => {},
  );
  assert.equal(cam.stats().callTxHeight, 144);
  assert.equal(cam.stats().callTxFps, undefined, 'negative fps on counter reset must not report negative fps');

  // Null/missing-values report must clear stale TX telemetry rather than retaining previous height/fps.
  assert.equal(sampleCallReport(null, linkB, () => {}, () => {}), 'unknown');
  assert.equal(cam.stats().callTxHeight, undefined);
  assert.equal(cam.stats().callTxKbps, undefined);
  linkB.close();
});

test('validCallSdp enforces v=0 header, unique audio/video media lines, and size limit without regex drift', async () => {
  const { validCallSdp } = await import('./camera.mjs');
  assert.equal(validCallSdp('v=0\r\nm=audio 9 RTP/AVP 0\r\n'), true);
  assert.equal(validCallSdp('v=0\nm=video 9 RTP/AVP 96\nm=audio 9 RTP/AVP 97\n'), true);
  assert.equal(validCallSdp('v=0\r\nm=audio 9 RTP/AVP 97\r\nm=video 9 RTP/AVP 96'), true);
  assert.equal(validCallSdp('v=0\r\nm=video 9 RTP/AVP 96\r\n'), false);
  assert.equal(validCallSdp('v=0\r\nm=audio 9\r\nm=audio 9\r\n'), false);
  assert.equal(validCallSdp('v=0\r\nm=audio 9\r\nm=application 9\r\n'), false);
  assert.equal(validCallSdp('v=0\r\nm=audio 9\r\nm= 9\r\n'), false);
  assert.equal(validCallSdp('m=audio 9\r\n'), false);
  assert.equal(validCallSdp('v=0\r\nm=audio 9\r\n', 10), false);
  // Bare \r, \u2028, \u2029 line terminators and control-char delimiters (NUL/tab) must be handled strictly.
  assert.equal(validCallSdp('v=0\rm=audio 9\rm=application 9'), false);
  assert.equal(validCallSdp('v=0\nm=audio 9\u2028m=application 9'), false);
  assert.equal(validCallSdp('v=0\nm=audio 9\u2029m=application 9'), false);
  assert.equal(validCallSdp('v=0\rm=audio 9\rm=audio 9'), false);
  assert.equal(validCallSdp('v=0\nm=audio\0 9\n'), false);
  assert.equal(validCallSdp('v=0\nm=audio\t9\n'), false);
  assert.equal(validCallSdp('v=0\nm=audio 9\nm=video\0 9\n'), false);
  assert.equal(validCallSdp('v=0\rm=audio 9\rm=video 9'), true);
  assert.equal(validCallSdp('v=0\u2028m=audio 9\u2029m=video 9'), true);
  assert.equal(validCallSdp('v=0\nm=audio'), true);
});

test('cameraControl quality callback does not skip surviving links when an earlier link closes mid-callback', () => {
  const s1 = sender();
  const s2 = sender();
  const s3 = sender();
  const camera = cameraControl({ getSettings: () => ({ height: 180 }), applyConstraints: async () => {} }, true);
  const tiers1 = [];
  const tiers2 = [];
  const tiers3 = [];
  let link1;
  let link3;
  link1 = camera.attach(s1, (tier) => {
    tiers1.push(tier);
    // Close link1 itself AND close link3 mid-callback: link2 must still be called, link3 must be skipped!
    link1.close();
    link3.close();
  });
  const link2 = camera.attach(s2, (tier) => {
    tiers2.push(tier);
  });
  link3 = camera.attach(s3, (tier) => {
    tiers3.push(tier);
  });

  // Drive local policy to tier 1 (3 sustained slow samples).
  observe(camera, slow, 3);
  assert.deepEqual(tiers1, [1]);
  assert.deepEqual(tiers2, [1]);
  assert.deepEqual(tiers3, []);
  link2.close();
});
