import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import {
  DEFAULT_CONTROL_LIMITS,
  LANE_PILOT_BUTTONS,
  LANE_PILOT_SCHEMA,
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  createBotControllerProvider,
  createInputRecorder,
  createMemoryEndpoint,
  createNodeWorkerEndpoint,
  createReplayController,
  createWebWorkerEndpoint,
  decideLanePilotPad,
  parseBotEnvelope,
  parseTape,
  serializeTape,
  validateObservation,
  validateControlLimits,
  validatePadInput,
  type BotEndpoint,
  type BotInputTape,
  type BotMessageListener,
  type BotObservation,
  type HostToBotMessage,
  type InputSource,
  type PadInput,
  type Slot,
  type WebWorkerLike,
} from './index.mts';

const trackObs = (overrides: Record<string, boolean | number | string | null> = {}): BotObservation => ({
  schema: LANE_PILOT_SCHEMA,
  view: 'player',
  fields: {
    lateralOffset: 0.2,
    headingError: 0.05,
    upcomingCurve: 0.1,
    speedRatio: 0.6,
    obstacleSide: 0,
    offTrack: false,
    ...overrides,
  },
});

const validPad = (overrides: Partial<PadInput> = {}): PadInput => ({
  buttons: 1,
  lx: 12,
  ly: 0,
  cx: 0,
  cy: 0,
  ...overrides,
});

test('observation validation rejects raw memory, non-plain objects, non-finite numbers, cycles, and oversized payloads', () => {
  const ok = validateObservation(trackObs({ lateralOffset: -0 }));
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(Object.is(ok.value.fields.lateralOffset, 0), true);
    assert.equal(Object.isFrozen(ok.value.fields), true);
  }

  // Raw memory / binary views must always be rejected.
  const rdram = new Uint8Array(64);
  const sab = new SharedArrayBuffer(16);
  const cases: unknown[] = [
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { rdram } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { buf: rdram.buffer } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { shared: sab } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { view: new DataView(rdram.buffer) } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { fn: () => 1 } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { map: new Map() } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { date: new Date() } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { nan: Number.NaN } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { inf: Number.POSITIVE_INFINITY } },
    { schema: LANE_PILOT_SCHEMA, view: 'privileged', fields: { speed: 1 } },
    { schema: '', view: 'player', fields: {} },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: {}, rawDump: rdram },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { long: 'x'.repeat(200) } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { arr: Array.from({ length: 100 }, (_, i) => i) } },
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { a: { b: { c: { d: { e: 1 } } } } } },
  ];
  for (const bad of cases) {
    assert.equal(validateObservation(bad).ok, false);
  }

  // Circular reference rejected.
  const cyclic = { a: 1 };
  Object.defineProperty(cyclic, 'self', { enumerable: true, value: cyclic });
  assert.equal(validateObservation({ schema: LANE_PILOT_SCHEMA, view: 'player', fields: cyclic }).ok, false);

  // Getter / accessor rejected (prevents hidden lazy reads).
  const withGetter = Object.defineProperty({}, 'speed', {
    enumerable: true,
    get: () => 42,
  });
  assert.equal(validateObservation({ schema: LANE_PILOT_SCHEMA, view: 'player', fields: withGetter }).ok, false);

  // Byte-size cap rejected.
  const wideFields: Record<string, string> = {};
  for (let i = 0; i < 32; i++) wideFields[`k${i}`] = 'a'.repeat(120);
  assert.equal(
    validateObservation(
      { schema: LANE_PILOT_SCHEMA, view: 'player', fields: wideFields },
      {
        maxDepth: 4,
        maxKeysPerObject: 32,
        maxArrayLength: 64,
        maxStringLength: 128,
        maxNodes: 256,
        maxBytes: 1024,
      },
    ).ok,
    false,
  );
});

test('provider defensively clones observations and enforces schema/view match', async () => {
  const received: HostToBotMessage[] = [];
  const mem = createMemoryEndpoint(
    (msg) => {
      received.push(msg);
    },
    { clone: false },
  );
  const provider = createBotControllerProvider({ clock: () => 0 });
  provider.assignSeat(1, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA, view: 'player' });

  const mutableFields = { lateralOffset: 0.3, tags: [1, 2] };
  const res = provider.dispatch(1, {
    sourceFrame: 0,
    targetFrame: 0,
    observation: { schema: LANE_PILOT_SCHEMA, view: 'player', fields: mutableFields },
  });
  assert.equal(res.ok, true);
  // Mutating caller objects after dispatch cannot alter what the bot received.
  mutableFields.lateralOffset = -0.9;
  mutableFields.tags[0] = 999;

  const stepMsg = received.find((m) => m.kind === 'bot.step');
  assert.ok(stepMsg && stepMsg.kind === 'bot.step');
  assert.equal(stepMsg.observation.fields.lateralOffset, 0.3);
  assert.deepEqual(stepMsg.observation.fields.tags, [1, 2]);

  // Collect so seat has no pending, then test schema/view mismatches.
  provider.collect(1, 0);
  const badSchema = provider.dispatch(1, {
    sourceFrame: 1,
    targetFrame: 1,
    observation: { schema: 'other.schema.v1', view: 'player', fields: {} },
  });
  assert.equal(badSchema.ok, false);
  if (!badSchema.ok) assert.equal(badSchema.reason, 'schema-mismatch');

  const badView = provider.dispatch(1, {
    sourceFrame: 1,
    targetFrame: 1,
    observation: { schema: LANE_PILOT_SCHEMA, view: 'public', fields: {} },
  });
  assert.equal(badView.ok, false);
  if (!badView.ok) assert.equal(badView.reason, 'view-mismatch');

  await provider.close();
});

test('spoofed seat replies are rejected without affecting the target seat', async () => {
  let now = 0;
  const provider = createBotControllerProvider({ clock: () => now, maxConsecutiveInvalid: 2 });

  const seat0 = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: 0,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: validPad({ lx: 25 }),
      });
    }
  });

  // Malicious/buggy bot on seat 1 tries to reply claiming seat 0.
  const seat1 = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: 0, // spoofed!
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: validPad({ lx: -70 }),
      });
    }
  });

  provider.assignSeat(0, { endpoint: seat0.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(1, { endpoint: seat1.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  // Frame 0: seat 1 spoofs seat 0; seat 0 keeps its own pad, seat 1 gets neutral.
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
  provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
  const f0 = provider.collectFrame(0, [0, 1]);
  assert.deepEqual(f0.pads[0], validPad({ lx: 25 }));
  assert.deepEqual(f0.pads[1], NEUTRAL_PAD);
  assert.equal(f0.decisions[1]?.source, 'neutral-invalid');
  assert.equal(provider.seatInfo(1).stats.spoofedSeats, 1);
  assert.equal(provider.seatInfo(0).stats.spoofedSeats, 0);

  // Frame 1: second consecutive spoof auto-disables seat 1 and terminates its endpoint.
  now += 16;
  provider.dispatch(0, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  provider.dispatch(1, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  const f1 = provider.collectFrame(1, [0, 1]);
  assert.deepEqual(f1.pads[0], validPad({ lx: 25 }));
  assert.deepEqual(f1.pads[1], NEUTRAL_PAD);
  assert.equal(provider.seatInfo(1).status, 'disabled');
  assert.equal(provider.seatInfo(1).disabledReason, 'invalid-reply-limit');
  assert.equal(seat1.isTerminated(), true);
  assert.equal(provider.seatInfo(0).status, 'active');

  await provider.close();
});

test('stale generations, stale frames, and duplicate replies are rejected with independent per-seat generations', async () => {
  let now = 0;
  const provider = createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 10 });

  // Build an endpoint that deliberately ignores unsubscribe so we prove generation guards reject stragglers too.
  let leaked: BotMessageListener | undefined;
  let leakyTerminated = false;
  const leakyEndpoint: BotEndpoint = {
    postMessage() {},
    onMessage(handler) {
      leaked = handler;
      return () => {
        /* intentionally broken endpoint that fails to unsubscribe */
      };
    },
    terminate() {
      leakyTerminated = true;
    },
  };

  const seat2 = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: 2,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: validPad({ lx: 15 }),
      });
    }
  });

  const a1 = provider.assignSeat(1, { endpoint: leakyEndpoint, observationSchema: LANE_PILOT_SCHEMA });
  const a2 = provider.assignSeat(2, { endpoint: seat2.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.equal(a1.generation, 1);
  assert.equal(a2.generation, 1);

  // Release seat 1 -> bumps seat 1 generation only; seat 2 stays at generation 1.
  await provider.releaseSeat(1);
  assert.equal(leakyTerminated, true);
  assert.equal(provider.seatInfo(1).generation, 2);
  assert.equal(provider.seatInfo(2).generation, 1);

  // Reassign seat 1 with a new endpoint -> generation 3.
  const seat1Gen3 = createMemoryEndpoint();
  const a1b = provider.assignSeat(1, { endpoint: seat1Gen3.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.equal(a1b.generation, 3);
  assert.equal(provider.seatInfo(2).generation, 1);

  // Dispatch frame 0 on both seats.
  assert.equal(provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: trackObs() }).ok, true);
  assert.equal(provider.dispatch(2, { sourceFrame: 0, targetFrame: 0, observation: trackObs() }).ok, true);

  // Enforce at most one outstanding request per seat.
  const secondDispatch = provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
  assert.equal(secondDispatch.ok, false);
  if (!secondDispatch.ok) assert.equal(secondDispatch.reason, 'pending-exists');

  // Old leaked endpoint emits a stale-generation reply (gen 1) AND current endpoint emits stale generation (gen 2) and wrong frame (99).
  leaked?.({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: 1,
    targetFrame: 0,
    pad: validPad({ lx: -50 }),
  });
  seat1Gen3.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: 2,
    targetFrame: 0,
    pad: validPad({ lx: -40 }),
  });
  seat1Gen3.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: 3,
    targetFrame: 99,
    pad: validPad({ lx: -30 }),
  });

  // Stale messages must NOT poison frame 0: a valid timely reply still succeeds, and a duplicate is ignored.
  seat1Gen3.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: 3,
    targetFrame: 0,
    pad: validPad({ lx: 44 }),
  });
  seat1Gen3.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: 3,
    targetFrame: 0,
    pad: validPad({ lx: -44 }),
  });

  const frame0 = provider.collectFrame(0, [1, 2]);
  assert.deepEqual(frame0.pads[1], validPad({ lx: 44 }));
  assert.deepEqual(frame0.pads[2], validPad({ lx: 15 }));

  const info1 = provider.seatInfo(1);
  assert.equal(info1.stats.staleGenerations, 2);
  assert.equal(info1.stats.staleFrames, 1);
  assert.equal(info1.stats.duplicateReplies, 1);
  assert.equal(info1.stats.accepted, 1);

  await provider.close();
});

test('per-frame deadlines reject late replies, auto-disable silent bots, and isolate crashes', async () => {
  let now = 100;
  const provider = createBotControllerProvider({
    clock: () => now,
    defaultDeadlineMs: 10,
    maxConsecutiveTimeouts: 3,
  });

  const slowSeat = createMemoryEndpoint();
  const silentSeat = createMemoryEndpoint();
  const crashSeat = createMemoryEndpoint();
  const healthySeat = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: 3,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: validPad({ buttons: 1, lx: 10 }),
      });
    }
  });

  const g0 = provider.assignSeat(0, { endpoint: slowSeat.endpoint, observationSchema: LANE_PILOT_SCHEMA }).generation;
  provider.assignSeat(1, { endpoint: silentSeat.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(2, { endpoint: crashSeat.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(3, { endpoint: healthySeat.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  // Frame 0: slow bot replies 1ms past its per-frame 5ms deadline; crashSeat crashes mid-frame.
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs(), deadlineMs: 5 });
  provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: trackObs(), deadlineMs: 5 });
  provider.dispatch(2, { sourceFrame: 0, targetFrame: 0, observation: trackObs(), deadlineMs: 5 });
  provider.dispatch(3, { sourceFrame: 0, targetFrame: 0, observation: trackObs(), deadlineMs: 5 });

  crashSeat.emitError(new Error('OOM in worker'));
  now += 6; // past 5ms deadline
  slowSeat.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: g0,
    targetFrame: 0,
    pad: validPad({ lx: 50 }),
  });

  const f0 = provider.collectFrame(0, [0, 1, 2, 3]);
  assert.deepEqual(f0.pads[0], NEUTRAL_PAD);
  assert.equal(f0.decisions[0]?.source, 'neutral-timeout');
  assert.deepEqual(f0.pads[1], NEUTRAL_PAD);
  assert.equal(f0.decisions[1]?.source, 'neutral-timeout');
  assert.deepEqual(f0.pads[2], NEUTRAL_PAD);
  assert.equal(f0.decisions[2]?.source, 'neutral-crashed');
  assert.deepEqual(f0.pads[3], validPad({ buttons: 1, lx: 10 }));
  assert.equal(f0.decisions[3]?.source, 'bot');
  assert.equal(provider.seatInfo(0).stats.lateReplies, 1);
  assert.equal(provider.seatInfo(2).status, 'crashed');
  assert.equal(crashSeat.isTerminated(), true);

  // Frame 1: slow bot recovers on time (resets timeout streak); silent bot misses #2.
  now += 16;
  provider.dispatch(0, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  provider.dispatch(1, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  provider.dispatch(3, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  now += 4;
  slowSeat.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: g0,
    targetFrame: 1,
    pad: validPad({ lx: -20 }),
  });
  // Also send an out-of-date late reply for frame 0; must be ignored without hurting frame 1!
  slowSeat.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: g0,
    targetFrame: 0,
    pad: validPad({ lx: 77 }),
  });
  const f1 = provider.collectFrame(1, [0, 1, 2, 3]);
  assert.deepEqual(f1.pads[0], validPad({ lx: -20 }));
  assert.equal(provider.seatInfo(0).consecutiveTimeouts, 0);
  assert.equal(provider.seatInfo(0).stats.staleFrames, 1);
  assert.equal(f1.decisions[1]?.source, 'neutral-timeout');

  // Frame 2: silent bot misses #3 -> auto-disabled and terminated; human can reclaim seat 1.
  now += 16;
  provider.dispatch(1, { sourceFrame: 2, targetFrame: 2, observation: trackObs() });
  now += 12;
  const f2 = provider.collectFrame(2, [1]);
  assert.deepEqual(f2.pads[1], NEUTRAL_PAD);
  assert.equal(provider.seatInfo(1).status, 'disabled');
  assert.equal(provider.seatInfo(1).disabledReason, 'timeout-limit');
  assert.equal(silentSeat.isTerminated(), true);

  // Human reclaims seat 1 cleanly.
  await provider.releaseSeat(1, 'human-reclaimed');
  assert.equal(provider.seatInfo(1).status, 'unassigned');

  await provider.close();
});

test('out-of-range axes and disallowed button bits are rejected with neutral fallback', async () => {
  const provider = createBotControllerProvider({ clock: () => 0, maxConsecutiveInvalid: 10 });
  const badPads: unknown[] = [
    { buttons: 0, lx: 81, ly: 0, cx: 0, cy: 0 },
    { buttons: 0, lx: -81, ly: 0, cx: 0, cy: 0 },
    { buttons: 0, lx: 1.5, ly: 0, cx: 0, cy: 0 },
    { buttons: 0, lx: Number.POSITIVE_INFINITY, ly: 0, cx: 0, cy: 0 },
    { buttons: 1 << 4, lx: 0, ly: 0, cx: 0, cy: 0 }, // bit 4 disallowed by buttonMask 0x0003
    { buttons: -1, lx: 0, ly: 0, cx: 0, cy: 0 },
    { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0, extra: 1 },
  ];
  let idx = 0;
  const mem = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: 0,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: badPads[idx++],
      });
    }
  });

  provider.assignSeat(0, {
    endpoint: mem.endpoint,
    observationSchema: LANE_PILOT_SCHEMA,
    controls: { ...DEFAULT_CONTROL_LIMITS, buttonMask: 0x0003 },
  });

  for (let frame = 0; frame < badPads.length; frame++) {
    provider.dispatch(0, { sourceFrame: frame, targetFrame: frame, observation: trackObs() });
    const d = provider.collect(0, frame);
    assert.deepEqual(d.pad, NEUTRAL_PAD);
    assert.equal(d.source, 'neutral-invalid');
  }
  assert.equal(provider.seatInfo(0).stats.invalidPads, badPads.length);

  await provider.close();
});

test('recorded input tape replays exact pads including releases and fallbacks without rerunning bots', async () => {
  let now = 0;
  let botCalls = 0;
  const provider = createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 10 });

  const script: (PadInput | 'timeout' | 'invalid')[] = [
    validPad({ buttons: 1, lx: 20 }),
    validPad({ buttons: 1, lx: 20 }), // held same input
    validPad({ buttons: 0, lx: 0 }), // explicit release
    'timeout', // neutral fallback on timeout
    validPad({ buttons: 1, lx: -35 }),
    'invalid', // neutral fallback on invalid pad
    validPad({ buttons: 1, lx: 5 }),
  ];

  const mem = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind !== 'bot.step') return;
    botCalls += 1;
    const action = script[msg.targetFrame];
    if (action === 'timeout') return;
    const pad = action === 'invalid' ? { buttons: 0, lx: 999, ly: 0, cx: 0, cy: 0 } : action;
    ctx.reply({
      version: PROTOCOL_VERSION,
      kind: 'bot.input',
      seat: 0,
      generation: msg.generation,
      targetFrame: msg.targetFrame,
      pad,
    });
  });

  provider.assignSeat(0, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  const liveDecisions = [];
  for (let frame = 0; frame < script.length; frame++) {
    now = frame * 16;
    assert.equal(provider.dispatch(0, { sourceFrame: frame, targetFrame: frame, observation: trackObs() }).ok, true);
    liveDecisions.push(provider.collect(0, frame));
  }
  assert.equal(botCalls, script.length);

  // Rollback simulation: re-collecting frames 2..5 reuses recorded inputs and NEVER calls the bot again.
  for (let frame = 2; frame <= 5; frame++) {
    const blocked = provider.dispatch(0, { sourceFrame: frame, targetFrame: frame, observation: trackObs() });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.reason, 'already-recorded');
    const replayed = provider.collect(0, frame);
    assert.equal(replayed.replayed, true);
    assert.deepEqual(replayed.pad, liveDecisions[frame]!.pad);
    assert.equal(replayed.source, liveDecisions[frame]!.source);
  }
  assert.equal(botCalls, script.length);

  // Close provider completely (no bots exist anymore), round-trip tape through JSON, and replay.
  const tape = provider.exportTape();
  await provider.close();
  const roundTripped = parseTape(serializeTape(tape));
  const replay = createReplayController(roundTripped);

  for (let frame = 0; frame < script.length; frame++) {
    const entry = replay.padFor(0, frame);
    assert.ok(entry);
    assert.deepEqual(entry.pad, liveDecisions[frame]!.pad);
    assert.equal(entry.source, liveDecisions[frame]!.source);
    assert.deepEqual(replay.padsForFrame(frame)[0], liveDecisions[frame]!.pad);
  }
  // Delta compression: frame 1 repeated frame 0 identically, so changes < total frames.
  assert.ok(roundTripped.tracks[0]!.changes.length < script.length);
  // Corrupt tape rejected.
  assert.throws(() => parseTape('{"version":99,"tracks":[]}'));
});

test('real Node worker_threads example Bot runs end-to-end, respects deadlines, and cleans up resources', async () => {
  const provider = createBotControllerProvider({ defaultDeadlineMs: 1000, maxConsecutiveTimeouts: 8 });
  const worker = new Worker(new URL('./example-worker.mts', import.meta.url));
  let exited = false;
  worker.once('exit', () => {
    exited = true;
  });

  try {
    provider.assignSeat(1, {
      endpoint: createNodeWorkerEndpoint(worker),
      observationSchema: LANE_PILOT_SCHEMA,
      view: 'player',
    });

    const scenarios: BotObservation[] = [
      trackObs({ lateralOffset: 0.4, headingError: 0.1, upcomingCurve: 0, speedRatio: 0.5 }),
      trackObs({ lateralOffset: -0.35, headingError: -0.05, upcomingCurve: 0.7, speedRatio: 0.85 }),
      trackObs({ lateralOffset: 0.0, headingError: 0.0, upcomingCurve: -0.8, speedRatio: 0.65 }),
    ];

    for (let frame = 0; frame < scenarios.length; frame++) {
      const obs = scenarios[frame]!;
      const dispatch = provider.dispatch(1, { sourceFrame: frame, targetFrame: frame, observation: obs });
      assert.equal(dispatch.ok, true);
      await provider.waitForFrame(frame, [1]);
      const decision = provider.collect(1, frame);
      assert.equal(decision.source, 'bot');
      // Real worker output matches pure deterministic controller bit-for-bit.
      assert.deepEqual(decision.pad, decideLanePilotPad(obs, DEFAULT_CONTROL_LIMITS));
    }

    // Verify handshake metadata arrived from real worker.
    const info = provider.seatInfo(1);
    assert.equal(info.ready, true);
    assert.equal(info.botName, 'lane-pilot');
    assert.equal(info.botMode, 'deterministic');
    assert.equal(info.playerViewOnly, true);

    // Verify sharp curve high-speed frame chose brake, and mid-speed sharp curve chose gas+drift.
    assert.equal((provider.recordedPad(1, 1)!.pad.buttons & LANE_PILOT_BUTTONS.BRAKE) !== 0, true);
    assert.equal((provider.recordedPad(1, 2)!.pad.buttons & LANE_PILOT_BUTTONS.DRIFT) !== 0, true);

    // Frame 3 with 0ms deadline forces neutral fallback without blocking.
    provider.dispatch(1, { sourceFrame: 3, targetFrame: 3, observation: scenarios[0]!, deadlineMs: 0 });
    const forcedTimeout = provider.collect(1, 3);
    assert.deepEqual(forcedTimeout.pad, NEUTRAL_PAD);
    assert.equal(forcedTimeout.source, 'neutral-timeout');

    // Unassigned seat 0 and undispatched frame 4 both resolve cleanly to neutral and record in tape.
    const unassigned = provider.collect(0, 0);
    assert.deepEqual(unassigned.pad, NEUTRAL_PAD);
    assert.equal(unassigned.source, 'neutral-unassigned');
    const missing = provider.collect(1, 4);
    assert.deepEqual(missing.pad, NEUTRAL_PAD);
    assert.equal(missing.source, 'neutral-missing');
  } finally {
    // Cleanup terminates the real worker thread cleanly even on assertion failure.
    await provider.close();
  }
  assert.equal(exited, true);
});

test('unexpected real Worker termination transitions only that seat to crashed with neutral fallback', async () => {
  const provider = createBotControllerProvider({ defaultDeadlineMs: 1000 });
  const worker1 = new Worker(new URL('./example-worker.mts', import.meta.url));
  const worker2 = new Worker(new URL('./example-worker.mts', import.meta.url));

  try {
    provider.assignSeat(1, { endpoint: createNodeWorkerEndpoint(worker1), observationSchema: LANE_PILOT_SCHEMA });
    provider.assignSeat(2, { endpoint: createNodeWorkerEndpoint(worker2), observationSchema: LANE_PILOT_SCHEMA });

    // Kill worker1 externally to simulate an unexpected crash/exit.
    await worker1.terminate();
    await new Promise((resolve) => setTimeout(resolve, 15));

    assert.equal(provider.seatInfo(1).status, 'crashed');
    assert.equal(provider.seatInfo(1).stats.crashes, 1);
    assert.equal(provider.seatInfo(2).status, 'active');

    const d1 = provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
    assert.equal(d1.ok, false);
    if (!d1.ok) assert.equal(d1.reason, 'crashed');

    const d2 = provider.dispatch(2, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
    assert.equal(d2.ok, true);
    await provider.waitForFrame(0, [2]);
    const frame0 = provider.collectFrame(0, [1, 2]);
    assert.deepEqual(frame0.pads[1], NEUTRAL_PAD);
    assert.equal(frame0.decisions[0]?.source, 'neutral-crashed');
    assert.equal(frame0.decisions[1]?.source, 'bot');
  } finally {
    await provider.close();
  }
});

test('resource cleanup unsubscribes all listeners, terminates replaced/closed endpoints, and cancels active waits', async () => {
  const provider = createBotControllerProvider({ defaultDeadlineMs: 5000 });
  let term1 = 0;
  let term2 = 0;
  const ep1 = createMemoryEndpoint(undefined, { onTerminate: () => void term1++ });
  const ep2 = createMemoryEndpoint(undefined, { onTerminate: () => void term2++ });

  provider.assignSeat(0, { endpoint: ep1.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.ok(ep1.listenerCount() > 0);

  // Replacing seat 0 cleans up ep1 completely.
  provider.assignSeat(0, { endpoint: ep2.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.equal(ep1.isTerminated(), true);
  assert.equal(ep1.listenerCount(), 0);
  assert.equal(term1, 1);
  assert.ok(ep2.listenerCount() > 0);

  // Start a long waitForFrame and close mid-wait; promise must resolve immediately without hanging timer.
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs(), deadlineMs: 5000 });
  const waiting = provider.waitForFrame(0, [0]);
  await provider.close();
  await waiting;

  assert.equal(ep2.isTerminated(), true);
  assert.equal(ep2.listenerCount(), 0);
  assert.equal(term2, 1);

  // Calling close() again is idempotent.
  await provider.close();
  assert.equal(term2, 1);

  // WebWorkerLike adapter also cleans up listeners and terminates cleanly.
  const webListeners = new Map<string, Set<EventListener>>();
  let webTerminated = false;
  const fakeWebWorker: WebWorkerLike = {
    postMessage() {},
    addEventListener(type, fn) {
      let set = webListeners.get(type);
      if (!set) webListeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener(type, fn) {
      webListeners.get(type)?.delete(fn);
    },
    terminate() {
      webTerminated = true;
    },
  };
  const webEp = createWebWorkerEndpoint(fakeWebWorker);
  const unsub = webEp.onMessage(() => {});
  unsub();
  await webEp.terminate();
  assert.equal(webTerminated, true);
  for (const set of webListeners.values()) assert.equal(set.size, 0);
});

test('the web endpoint keeps arbitrary wire data untrusted through a real MessagePort', async (t) => {
  const { port1, port2 } = new MessageChannel();
  const endpoint = createWebWorkerEndpoint(port1);
  const provider = createBotControllerProvider({ defaultDeadlineMs: 2000 });
  t.after(async () => {
    await provider.close();
    port2.close();
  });
  const { generation } = provider.assignSeat(0, { endpoint, observationSchema: LANE_PILOT_SCHEMA });
  for (const frame of [0, 1, 2]) {
    assert.ok(provider.dispatch(0, { sourceFrame: frame, targetFrame: frame, observation: trackObs() }).ok);
    port2.postMessage(
      frame === 0
        ? new Uint8Array(3)
        : {
            version: PROTOCOL_VERSION,
            kind: 'bot.input',
            seat: 0,
            generation,
            targetFrame: frame,
            pad: frame === 1 ? { ...validPad(), lx: 'bad' } : validPad(),
          },
    );
    await provider.waitForFrame(frame, [0]);
    const result = provider.collect(0, frame);
    assert.equal(result.source, frame === 2 ? 'bot' : 'neutral-invalid');
    assert.deepEqual(result.pad, frame === 2 ? validPad() : NEUTRAL_PAD);
  }
  const { stats } = provider.seatInfo(0);
  assert.equal(stats.malformedMessages, 1);
  assert.equal(stats.invalidPads, 1);
  assert.equal(stats.accepted, 1);
  await provider.close();
  assert.throws(
    () => endpoint.postMessage({ version: PROTOCOL_VERSION, kind: 'bot.stop', seat: 0, generation, reason: 'done' }),
    /terminated/,
  );
});

test('wire decoders never evaluate a getter, including a hidden field replacing an expected key', () => {
  const get = () => assert.fail('decoder invoked a getter');
  const controls = Object.defineProperty({ ...DEFAULT_CONTROL_LIMITS }, 'stickMin', { get });
  const pad = Object.defineProperty(validPad(), 'buttons', { get });
  const observation = Object.defineProperty({ view: 'player', fields: {}, extra: 1 }, 'schema', { get });
  const envelope = Object.defineProperty({ version: PROTOCOL_VERSION, kind: 'bot.ready', seat: 0 }, 'generation', {
    get,
  });
  assert.equal(validateControlLimits(controls).ok, false);
  assert.equal(validatePadInput(pad, DEFAULT_CONTROL_LIMITS).ok, false);
  assert.equal(validateObservation(observation).ok, false);
  assert.equal(parseBotEnvelope(envelope).ok, false);
});

test('a listener removed during delivery receives only the message already in progress', () => {
  const memory = createMemoryEndpoint();
  const seen: string[] = [];
  const unsubscribe = memory.endpoint.onMessage(() => {
    seen.push('first');
    removeSecond();
  });
  const removeSecond = memory.endpoint.onMessage(() => seen.push('second'));
  memory.emitMessage(0);
  memory.emitMessage(1);
  unsubscribe();
  assert.deepEqual(seen, ['first', 'second', 'first']);
  assert.equal(memory.listenerCount(), 0);
});

test('single-listener delivery honors snapshot semantics when subscribing or unsubscribing mid-emit', () => {
  const memory = createMemoryEndpoint();
  const seen: string[] = [];
  let unsubSecond: (() => void) | null = null;
  const unsubFirst = memory.endpoint.onMessage((msg) => {
    seen.push(`first:${String(msg)}`);
    if (msg === 'a') {
      unsubSecond = memory.endpoint.onMessage((m) => seen.push(`second:${String(m)}`));
    }
  });
  memory.emitMessage('a');
  memory.emitMessage('b');
  unsubFirst();
  memory.emitMessage('c');
  unsubSecond?.();
  memory.emitMessage('d');
  assert.deepEqual(seen, ['first:a', 'first:b', 'second:b', 'second:c']);
  assert.equal(memory.listenerCount(), 0);
});

test('observation maxBytes matches exact UTF-8 JSON length for ASCII, escapes, Unicode, emoji, and lone surrogates', () => {
  const encoder = new TextEncoder();
  const cases = [
    { text: 'plain-ascii', n: 0, neg: -2147483648, flt: 0.125, flag: true, nil: null, arr: [] as number[] },
    { text: 'quote"slash\\tab\tline\nctrl\u0007', arr: [1, 2, 3] },
    { text: 'café 日本語 🏁', pair: '\ud83d\ude00', loneHi: '\ud83d', loneLo: '\ude00', rev: '\ude00\ud83d' },
    { nested: { a: [false, null, 'x'], b: { c: 42 } } },
  ];
  for (const fields of cases) {
    const obs: BotObservation = { schema: LANE_PILOT_SCHEMA, view: 'player', fields };
    const exactBytes = encoder.encode(JSON.stringify(obs)).byteLength;
    const atLimit = validateObservation(obs, {
      maxDepth: 4,
      maxKeysPerObject: 32,
      maxArrayLength: 64,
      maxStringLength: 128,
      maxNodes: 256,
      maxBytes: exactBytes,
    });
    assert.equal(atLimit.ok, true, `expected pass at exact byte limit ${exactBytes}`);
    const underLimit = validateObservation(obs, {
      maxDepth: 4,
      maxKeysPerObject: 32,
      maxArrayLength: 64,
      maxStringLength: 128,
      maxNodes: 256,
      maxBytes: exactBytes - 1,
    });
    assert.equal(underLimit.ok, false, `expected fail at ${exactBytes - 1} < ${exactBytes}`);
    if (!underLimit.ok) {
      assert.match(underLimit.reason, new RegExp(`\\(${exactBytes} > ${exactBytes - 1}\\)`));
    }
  }
});

test('replay controller handles sequential, rollback, out-of-range, and jumping frame queries identically', () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const ep = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      const k = Math.floor(msg.targetFrame / 4);
      ctx.reply({
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: msg.seat,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad: validPad({ buttons: k & 3, lx: (k * 7) % 60 }),
      });
    }
  });
  provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  for (let f = 5; f <= 40; f++) {
    provider.dispatch(0, { sourceFrame: f, targetFrame: f, observation: trackObs() });
    provider.collect(0, f);
  }
  const replay = createReplayController(provider.exportTape());
  // Out-of-bounds before firstFrame and after lastFrame
  assert.equal(replay.padFor(0, 4), null);
  assert.deepEqual(replay.padAt(0, 4), NEUTRAL_PAD);
  assert.equal(replay.padFor(0, 41), null);
  assert.deepEqual(replay.padAt(0, 41), NEUTRAL_PAD);
  // Sequential forward, then rollback window, then random jumps
  const queryOrder = [5, 6, 7, 8, 9, 10, 6, 7, 8, 39, 40, 12, 13, 25, 5, 40];
  for (const f of queryOrder) {
    const k = Math.floor(f / 4);
    const expected = validPad({ buttons: k & 3, lx: (k * 7) % 60 });
    assert.deepEqual(replay.padAt(0, f), expected);
    assert.deepEqual(replay.padsForFrame(f)[0], expected);
    assert.equal(replay.padFor(0, f)?.frame, f);
    assert.deepEqual(replay.padFor(0, f)?.pad, expected);
  }
  void provider.close();
});

test('validateObservation preserves exact nested diagnostic field paths on rejection without invoking getters', () => {
  let getterHits = 0;
  const cyc: Record<string, unknown> = { a: 1 };
  cyc.self = cyc;
  const arrCyc: unknown[] = [1];
  arrCyc.push(arrCyc);

  const expected: Array<[unknown, string]> = [
    [{ schema: 'a.v1', view: 'public', fields: { a: [1, , 3] } }, 'fields.a[1] must not be sparse'],
    [
      {
        schema: 'a.v1',
        view: 'player',
        fields: {
          arr: [Object.defineProperty({}, 'a', { get() { getterHits++; return 1; }, enumerable: true })],
        },
      },
      'fields.arr[0].a must be a data property',
    ],
    [{ schema: 'a.v1', view: 'player', fields: { buf: new Uint8Array(4) } }, 'fields.buf must not contain raw binary or memory buffers'],
    [{ schema: 'a.v1', view: 'player', fields: { bad: NaN } }, 'fields.bad must be a finite number'],
    [{ schema: 'a.v1', view: 'player', fields: { constructor: 1 } }, 'fields.constructor is forbidden'],
    [{ schema: 'a.v1', view: 'player', fields: { deep: [[[[[1]]]]] } }, 'fields.deep[0][0][0] exceeds maxDepth (4)'],
    [{ schema: 'a.v1', view: 'player', fields: { cyc } }, 'fields.cyc.self contains a circular reference'],
    [{ schema: 'a.v1', view: 'player', fields: { arrCyc } }, 'fields.arrCyc[1] contains a circular reference'],
  ];

  for (const [payload, reason] of expected) {
    const res = validateObservation(payload);
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, reason);
  }
  assert.equal(getterHits, 0);
});

test('parseTape rejects extra pad keys, __proto__, non-neutral fallbacks, and out-of-range axes', () => {
  const baseEntry = {
    seat: 0,
    frame: 0,
    generation: 1,
    source: 'bot',
    pad: { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 },
  };
  const wrap = (entry: unknown) =>
    JSON.stringify({ version: PROTOCOL_VERSION, tracks: [{ seat: 0, firstFrame: 0, lastFrame: 0, changes: [entry] }] });

  const ok = parseTape(wrap(baseEntry));
  assert.equal(ok.tracks[0]?.changes[0]?.pad, NEUTRAL_PAD);

  assert.throws(() => parseTape(wrap({ ...baseEntry, pad: { ...baseEntry.pad, extra: 1 } })));
  assert.throws(() =>
    parseTape(
      '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"source":"bot","pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"__proto__":0}}]}]}',
    ),
  );
  assert.throws(() =>
    parseTape(wrap({ ...baseEntry, source: 'neutral-timeout', pad: { buttons: 1, lx: 0, ly: 0, cx: 0, cy: 0 } })),
  );
  assert.throws(() => parseTape(wrap({ ...baseEntry, pad: { buttons: 0, lx: 99999, ly: 0, cx: 0, cy: 0 } })));
});

test('serializeTape(parseTape(...)) canonicalizes reordered pad keys and normalizes -0', () => {
  const reordered = JSON.stringify({
    version: PROTOCOL_VERSION,
    tracks: [
      {
        seat: 0,
        firstFrame: 0,
        lastFrame: 1,
        changes: [
          { seat: 0, frame: 0, generation: 1, source: 'bot', pad: { cy: 0, cx: -5, ly: 10, lx: 20, buttons: 3 } },
          { seat: 0, frame: 1, generation: 1, source: 'bot', pad: { lx: 1, buttons: 0, cy: 0, cx: 0, ly: 0 } },
        ],
      },
    ],
  }).replace('"cy":0,"cx":-5', '"cy":-0,"cx":-5');

  const parsed = parseTape(reordered);
  assert.deepEqual(Object.keys(parsed.tracks[0]!.changes[0]!.pad), ['buttons', 'lx', 'ly', 'cx', 'cy']);
  assert.ok(Object.is(parsed.tracks[0]!.changes[0]!.pad.cy, 0));
  assert.equal(
    serializeTape(parsed),
    '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":1,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":3,"lx":20,"ly":10,"cx":-5,"cy":0},"source":"bot"},{"seat":0,"frame":1,"generation":1,"pad":{"buttons":0,"lx":1,"ly":0,"cx":0,"cy":0},"source":"bot"}]}]}',
  );
});

test('4-seat mixed sparse/dense recorder, partial export immutability, trusted vs public parity, and replay seeks match per-frame oracle', async () => {
  // Independent per-frame ground-truth map
  const truth: Map<number, { seat: Slot; frame: number; generation: number; pad: PadInput; source: string }>[] = [
    new Map(),
    new Map(),
    new Map(),
    new Map(),
  ];
  const lastRecorded: (number | null)[] = [null, null, null, null];
  const rec = createInputRecorder();
  const recordBoth = (entry: { seat: Slot; frame: number; generation: number; pad: PadInput; source: InputSource }) => {
    rec.record(entry);
    const map = truth[entry.seat]!;
    const prevLast = lastRecorded[entry.seat];
    if (prevLast !== null && entry.frame > prevLast + 1) {
      const prev = map.get(prevLast)!;
      for (let gf = prevLast + 1; gf < entry.frame; gf++) {
        map.set(gf, { seat: entry.seat, frame: gf, generation: prev.generation, pad: { ...NEUTRAL_PAD }, source: 'neutral-missing' });
      }
    }
    lastRecorded[entry.seat] = entry.frame;
    map.set(entry.frame, { ...entry, pad: { ...entry.pad } });
  };

  let partialTape: BotInputTape | null = null;
  let partialJson = '';
  for (let f = 0; f <= 300; f++) {
    // Seat 0: dense with generation bump at 120
    recordBoth({
      seat: 0,
      frame: f,
      generation: f >= 120 ? 2 : 1,
      pad: f % 3 === 0 ? { buttons: 1, lx: 10, ly: 0, cx: 0, cy: 0 } : { buttons: f & 7, lx: ((f * 7) % 121) - 60, ly: 0, cx: 0, cy: 0 },
      source: 'bot',
    });
    // Seat 1: sparse with gaps
    if ((f >= 10 && f <= 80) || (f >= 160 && f <= 260)) {
      recordBoth({
        seat: 1,
        frame: f,
        generation: 1,
        pad: f >= 200 ? { buttons: 2, lx: -20, ly: 0, cx: 0, cy: 0 } : { buttons: 4, lx: 20, ly: 0, cx: 0, cy: 0 },
        source: 'bot',
      });
    }
    // Seat 2: source transitions + gap
    if (f < 30 || (f >= 40 && f <= 100) || f >= 220) {
      const source: InputSource =
        f >= 15 && f < 25 ? 'neutral-timeout' : f >= 40 && f < 50 ? 'neutral-missing' : f >= 80 && f <= 100 ? 'neutral-disabled' : 'bot';
      recordBoth({
        seat: 2,
        frame: f,
        generation: f >= 220 ? 2 : 1,
        pad: source === 'bot' ? { buttons: 1, lx: 30, ly: 0, cx: 0, cy: 0 } : { ...NEUTRAL_PAD },
        source,
      });
    }
    // Seat 3: single frame at 40, huge gap to 250
    if (f === 40 || f >= 250) {
      recordBoth({
        seat: 3,
        frame: f,
        generation: 1,
        pad: f >= 260 ? { buttons: 8, lx: -40, ly: 40, cx: 0, cy: 0 } : { ...NEUTRAL_PAD },
        source: f >= 250 && f < 260 ? 'neutral-invalid' : 'bot',
      });
    }
    if (f === 90) {
      partialTape = rec.exportTape();
      partialJson = serializeTape(partialTape);
    }
  }
  // Partial export taken at frame 90 must stay immutable after frames 91..300 were appended.
  assert.equal(serializeTape(partialTape!), partialJson);

  const replay = createReplayController(parseTape(serializeTape(rec.exportTape())));
  const seeks = [0, 1, 2, 10, 40, 41, 80, 81, 159, 160, 249, 250, 300, 0, 299, 39, 9, 120, 119, 220, 35, 301, -1];
  for (const f of seeks) {
    const framePads = replay.padsForFrame(f);
    for (const s of [0, 1, 2, 3] as const) {
      const expected = truth[s]!.get(f) ?? null;
      assert.deepEqual(replay.padFor(s, f), expected, `replay.padFor(${s},${f})`);
      assert.deepEqual(rec.padFor(s, f), expected, `rec.padFor(${s},${f})`);
      assert.deepEqual(replay.padAt(s, f), expected ? expected.pad : NEUTRAL_PAD);
      assert.deepEqual(framePads[s], expected ? expected.pad : undefined);
    }
  }

  // Trusted internal recorder vs external public recorder parity (including gap-fill key order & no bot rerun on replay).
  const runProvider = async (external: boolean) => {
    let calls = 0;
    const provider = createBotControllerProvider({
      clock: () => 0,
      recorder: external ? createInputRecorder() : undefined,
    });
    const ep = createMemoryEndpoint(
      (msg, ctx) => {
        if (msg.kind === 'bot.step') {
          calls++;
          ctx.reply({
            version: PROTOCOL_VERSION,
            kind: 'bot.input',
            seat: msg.seat,
            generation: msg.generation,
            targetFrame: msg.targetFrame,
            pad: validPad({ buttons: 1, lx: (msg.targetFrame * 3) % 60 }),
          });
        }
      },
      { clone: false },
    );
    provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
    for (const f of [0, 1, 2, 10, 11]) {
      provider.dispatch(0, { sourceFrame: f, targetFrame: f, observation: trackObs() });
      provider.collect(0, f);
    }
    const callsAfterLive = calls;
    // Replay across gap & live frames without invoking bot again.
    const replayed = [0, 5, 10, 2, 11].map((f) => provider.collect(0, f));
    assert.equal(calls, callsAfterLive);
    assert.ok(replayed.every((d) => d.replayed === true));
    assert.equal(replayed[1]!.source, 'neutral-missing');
    const json = serializeTape(provider.exportTape());
    await provider.close();
    return { json, replayed };
  };
  const trusted = await runProvider(false);
  const pub = await runProvider(true);
  assert.deepEqual(trusted, pub, 'trusted internal recorder must produce byte-identical serialized tape and replay decisions');
});

test('validateObservation fast array & walk-state paths reject getters, setters, proxies, prototype getters, and reentrant proxies safely', () => {
  let getterHits = 0;

  // Array element with getter -> rejected without invoking getter.
  const arrWithGetter: unknown[] = [1, 2];
  Object.defineProperty(arrWithGetter, 1, {
    enumerable: true,
    get() {
      getterHits++;
      return 2;
    },
  });
  const r1 = validateObservation({ schema: 'a.v1', view: 'player', fields: { arr: arrWithGetter } });
  assert.equal(r1.ok, false);
  if (!r1.ok) assert.equal(r1.reason, 'fields.arr[1] must be a data property');

  // Array element with setter-only accessor -> rejected as data property.
  const arrWithSetter: unknown[] = [1, 2];
  Object.defineProperty(arrWithSetter, 1, {
    enumerable: true,
    set() {},
  });
  const r2 = validateObservation({ schema: 'a.v1', view: 'player', fields: { arr: arrWithSetter } });
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.reason, 'fields.arr[1] must be a data property');

  // Array element with explicit undefined data value -> unsupported type undefined (not data-property error).
  const r3 = validateObservation({ schema: 'a.v1', view: 'player', fields: { arr: [1, undefined] } });
  assert.equal(r3.ok, false);
  if (!r3.ok) assert.equal(r3.reason, 'fields.arr[1] has unsupported type undefined');

  // Sparse array when Array.prototype has an accessor at the hole index -> sparse error, prototype getter untouched.
  Object.defineProperty(Array.prototype, 1, {
    configurable: true,
    get() {
      getterHits++;
      return 99;
    },
  });
  try {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    const r4 = validateObservation({ schema: 'a.v1', view: 'player', fields: { arr: sparse } });
    assert.equal(r4.ok, false);
    if (!r4.ok) assert.equal(r4.reason, 'fields.arr[1] must not be sparse');
  } finally {
    delete (Array.prototype as Record<number, unknown>)[1];
  }

  // Proxy wrapping an array -> must never invoke proxy get trap for elements.
  const arrProxy = new Proxy([1, 2], {
    get(target, prop, receiver) {
      if (prop === 'length') return Reflect.get(target, prop, receiver);
      getterHits++;
      return 999;
    },
  });
  const r5 = validateObservation({ schema: 'a.v1', view: 'player', fields: { arr: arrProxy } });
  assert.equal(r5.ok, true);
  if (r5.ok) assert.deepEqual(r5.value.fields.arr, [1, 2]);

  // Reentrant Proxy calling validateObservation during nested walk -> shared walk state stays isolated.
  let innerOk = false;
  const reentrant = new Proxy(
    { x: 1 },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'x') {
          const inner = validateObservation({ schema: 'inner.v1', view: 'public', fields: { nested: [10, 20] } });
          innerOk = inner.ok && Array.isArray(inner.value.fields.nested) && inner.value.fields.nested[1] === 20;
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );
  const r6 = validateObservation({ schema: 'outer.v1', view: 'player', fields: { a: [reentrant], b: { c: 7 } } });
  assert.equal(innerOk, true);
  assert.equal(r6.ok, true);
  if (r6.ok) {
    assert.deepEqual(r6.value.fields.a, [{ x: 1 }]);
    assert.deepEqual(r6.value.fields.b, { c: 7 });
  }

  // Null-prototype nested object and -0 normalization inside arrays.
  const nullObj = Object.create(null) as Record<string, unknown>;
  nullObj.z = -0;
  const r7 = validateObservation({ schema: 'a.v1', view: 'player', fields: { nullObj, nums: [-0, 1] } });
  assert.equal(r7.ok, true);
  if (r7.ok) {
    const outNull = r7.value.fields.nullObj as Record<string, unknown>;
    const outNums = r7.value.fields.nums as readonly number[];
    assert.equal(Object.is(outNull.z, 0), true);
    assert.equal(Object.is(outNums[0], 0), true);
    assert.equal(Object.isFrozen(outNull), true);
    assert.equal(Object.isFrozen(outNums), true);
  }

  assert.equal(getterHits, 0);
});

test('fast bot.input envelope and pad validation reject setter-only accessors, non-enumerable fields, and normalize -0 through pad cache', async () => {
  let getterHits = 0;
  const provider = createBotControllerProvider({ clock: () => 0 });
  const ep = createMemoryEndpoint(undefined, { clone: false });
  const { generation } = provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  // Frame 0: setter-only pad property on envelope -> rejected via fallback without invoking anything.
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
  const setterEnv = { version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation, targetFrame: 0 };
  Object.defineProperty(setterEnv, 'pad', { enumerable: true, set() {} });
  ep.emitMessage(setterEnv);
  assert.equal(provider.collect(0, 0).source, 'neutral-invalid');
  assert.equal(provider.seatInfo(0).stats.malformedMessages, 1);

  // Frame 1: setter-only field inside pad -> rejected as invalid pad.
  provider.dispatch(0, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
  const setterPad = { lx: 0, ly: 0, cx: 0, cy: 0 };
  Object.defineProperty(setterPad, 'buttons', { enumerable: true, set() {} });
  ep.emitMessage({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation, targetFrame: 1, pad: setterPad });
  assert.equal(provider.collect(0, 1).source, 'neutral-invalid');
  assert.equal(provider.seatInfo(0).stats.invalidPads, 1);

  // Frame 2: non-enumerable getter replacing expected pad field with an extra enumerable key -> rejected, getter untouched.
  provider.dispatch(0, { sourceFrame: 2, targetFrame: 2, observation: trackObs() });
  const hiddenGetterPad = { lx: 0, ly: 0, cx: 0, cy: 0, extra: 1 };
  Object.defineProperty(hiddenGetterPad, 'buttons', {
    enumerable: false,
    get() {
      getterHits++;
      return 1;
    },
  });
  ep.emitMessage({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation, targetFrame: 2, pad: hiddenGetterPad });
  assert.equal(provider.collect(0, 2).source, 'neutral-invalid');

  // Frame 3 & 4: valid pad with -0 normalizes to +0 and remains frozen across cache hits.
  provider.dispatch(0, { sourceFrame: 3, targetFrame: 3, observation: trackObs() });
  ep.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation,
    targetFrame: 3,
    pad: { buttons: 1, lx: -0, ly: -0, cx: -0, cy: -0 },
  });
  const d3 = provider.collect(0, 3);
  assert.equal(d3.source, 'bot');
  assert.equal(Object.isFrozen(d3.pad), true);
  assert.equal(Object.is(d3.pad.lx, 0), true);
  assert.equal(Object.is(d3.pad.ly, 0), true);

  assert.equal(getterHits, 0);
  await provider.close();
});

test('pad cache and validateObservation walk-state cleanup stay immune to Array.prototype getters', async () => {
  // 1. Array.prototype getter at pad cache slot must never bypass frozen pad immutability or be invoked.
  const b = 1;
  const lx = 73;
  const ly = -19;
  const cx = 11;
  const cy = -7;
  // Exact 4096-entry padHashIndex from inspect-internal.mts
  let h = Math.imul(b ^ 0x9e3779b9, 2654435761);
  h = Math.imul(h ^ (lx + 128), 2246822519);
  h = Math.imul(h ^ (ly + 128), 3266489917);
  h = Math.imul(h ^ (cx + 128), 668265263);
  h = Math.imul(h ^ (cy + 128), 374761393);
  const cacheIdx = ((h ^ (h >>> 15)) >>> 0) & 4095;
  let padProtoHits = 0;
  Object.defineProperty(Array.prototype, cacheIdx, {
    configurable: true,
    get() {
      padProtoHits++;
      return { buttons: b, lx, ly, cx, cy }; // mutable spoofed object
    },
  });
  try {
    const provider = createBotControllerProvider({ clock: () => 0 });
    const ep = createMemoryEndpoint(undefined, { clone: false });
    const { generation } = provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
    provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
    ep.emitMessage({
      version: PROTOCOL_VERSION,
      kind: 'bot.input',
      seat: 0,
      generation,
      targetFrame: 0,
      pad: { buttons: b, lx, ly, cx, cy },
    });
    const d = provider.collect(0, 0);
    assert.equal(d.source, 'bot');
    assert.equal(Object.isFrozen(d.pad), true);
    assert.deepEqual(d.pad, { buttons: b, lx, ly, cx, cy });
    assert.equal(padProtoHits, 0);
    await provider.close();
  } finally {
    delete (Array.prototype as Record<number, unknown>)[cacheIdx];
  }

  // 2. Throwing getter on Array.prototype[1] + throwing Proxy mid-walk must not poison shared walk state.
  let arrProtoHits = 0;
  Object.defineProperty(Array.prototype, 1, {
    configurable: true,
    get() {
      arrProtoHits++;
      throw new Error('Array.prototype[1] getter invoked');
    },
  });
  try {
    const boom = new Proxy(
      { a: 1 },
      {
        ownKeys() {
          throw new Error('proxy-mid-walk');
        },
      },
    );
    const prevNested: Record<string, unknown> = { inner: boom };
    assert.throws(
      () => validateObservation({ schema: 'a.v1', view: 'player', fields: { nested: prevNested } }),
      /proxy-mid-walk/,
    );
    // Replace boom and re-validate prevNested while Array.prototype[1] still throws:
    // proves finally cleared ancestors/rawFields and pushAncestor/popAncestor never touch Array.prototype[1].
    prevNested.inner = { ok: 1 };
    const next = validateObservation({ schema: 'a.v1', view: 'player', fields: { nested: prevNested } });
    assert.equal(next.ok, true);
    assert.deepEqual(next.value.fields, { nested: { inner: { ok: 1 } } });
    assert.equal(arrProtoHits, 0);
  } finally {
    delete (Array.prototype as Record<number, unknown>)[1];
  }
});

test('trusted frozen bot pads still enforce stricter per-seat ControlLimits and cached endpoint snapshots isolate mid-delivery edits and faults', async () => {
  // 1. A frozen pad produced by decideLanePilotPad under default limits must still be rejected
  // when delivered to a seat configured with stricter buttonMask / stick bounds.
  const loosePad = decideLanePilotPad(trackObs({ lateralOffset: -0.9, upcomingCurve: 0.9, speedRatio: 0.6 }), DEFAULT_CONTROL_LIMITS);
  assert.ok(loosePad.buttons !== 0 && loosePad.lx !== 0);

  // Pre-populate the exact same padCache slot via recorder (untrusted path) before trusted bot pad uses it.
  const rec = createInputRecorder();
  rec.record({ seat: 0, frame: 0, generation: 1, pad: { ...loosePad }, source: 'bot' });
  const sharedPad = decideLanePilotPad(trackObs({ lateralOffset: -0.9, upcomingCurve: 0.9, speedRatio: 0.6 }), DEFAULT_CONTROL_LIMITS);
  assert.equal(Object.isFrozen(sharedPad), true);

  const strictControls: ControlLimits = Object.freeze({
    buttonMask: 0, // no buttons allowed
    stickMin: -10,
    stickMax: 10,
    cStickMin: 0,
    cStickMax: 0,
  });
  const provider = createBotControllerProvider({ clock: () => 0 });
  const ep = createMemoryEndpoint(undefined, { clone: false });
  const { generation } = provider.assignSeat(0, {
    endpoint: ep.endpoint,
    observationSchema: LANE_PILOT_SCHEMA,
    controls: strictControls,
  });
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
  ep.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation,
    targetFrame: 0,
    pad: sharedPad,
  });
  const d0 = provider.collect(0, 0);
  assert.equal(d0.source, 'neutral-invalid');
  assert.equal(provider.seatInfo(0).stats.invalidPads, 1);
  await provider.close();

  // 2. Cached multi-listener snapshot in worker-endpoint preserves snapshot semantics across
  // steady-state emits, mid-delivery unsubscribe/subscribe, reentrant emits, and throwing listeners.
  const mem = createMemoryEndpoint(undefined, { clone: false });
  const seen: string[] = [];
  let unsubB: (() => void) | null = null;
  let unsubC: (() => void) | null = null;
  let addedLate = false;
  mem.endpoint.onMessage((v) => {
    seen.push(`A:${String(v)}`);
    if (v === 'm2') {
      unsubB?.();
      if (!addedLate) {
        addedLate = true;
        mem.endpoint.onMessage((x) => seen.push(`D:${String(x)}`));
      }
    }
    if (v === 'm3') {
      throw new Error('listener-A-fault');
    }
  });
  unsubB = mem.endpoint.onMessage((v) => {
    seen.push(`B:${String(v)}`);
  });
  unsubC = mem.endpoint.onMessage((v) => {
    seen.push(`C:${String(v)}`);
  });
  // First emit builds cached snapshot [A, B, C]
  mem.emitMessage('m1');
  // Second emit reuses cached snapshot [A, B, C]; A unsubscribes B and adds D mid-delivery.
  // B must still see m2; D must NOT see m2.
  mem.emitMessage('m2');
  // Third emit rebuilds snapshot [A, C, D]; A throws, C and D must still run, and A's error rethrows.
  assert.throws(() => mem.emitMessage('m3'), /listener-A-fault/);
  // Fourth emit reuses rebuilt snapshot [A, C, D] cleanly.
  mem.emitMessage('m4');
  assert.deepEqual(seen, ['A:m1', 'B:m1', 'C:m1', 'A:m2', 'B:m2', 'C:m2', 'A:m3', 'C:m3', 'D:m3', 'A:m4', 'C:m4', 'D:m4']);
  unsubC();
  await mem.endpoint.terminate();
});

test('decideLanePilotPad with fractional or NaN stick limits is never trusted as a valid bot pad and tapes remain parseable', async () => {
  for (const badMax of [53.6, Number.NaN]) {
    const weirdControls: ControlLimits = { ...DEFAULT_CONTROL_LIMITS, stickMax: badMax };
    const badPad = decideLanePilotPad(
      trackObs({ lateralOffset: -1, upcomingCurve: 1, speedRatio: 0.5 }),
      weirdControls,
    );
    const provider = createBotControllerProvider({ clock: () => 0 });
    const ep = createMemoryEndpoint(undefined, { clone: false });
    const { generation } = provider.assignSeat(0, {
      endpoint: ep.endpoint,
      observationSchema: LANE_PILOT_SCHEMA,
      controls: DEFAULT_CONTROL_LIMITS,
    });
    provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() });
    ep.emitMessage({
      version: PROTOCOL_VERSION,
      kind: 'bot.input',
      seat: 0,
      generation,
      targetFrame: 0,
      pad: badPad,
    });
    const decision = provider.collect(0, 0);
    assert.equal(decision.source, 'neutral-invalid', `expected neutral-invalid for stickMax=${String(badMax)}`);
    assert.deepEqual(decision.pad, NEUTRAL_PAD);
    assert.equal(provider.seatInfo(0).stats.invalidPads, 1);
    const reparsed = parseTape(serializeTape(provider.exportTape()));
    assert.equal(reparsed.tracks[0]?.changes[0]?.source, 'neutral-invalid');
    await provider.close();
  }
});

test('worker-endpoint multi-listener dispatch invokes handlers without binding cached snapshot array as this', async () => {
  const mem = createMemoryEndpoint(undefined, { clone: false });
  const received: string[] = [];
  let seenThis: unknown = 'unset';
  mem.endpoint.onMessage(function (this: unknown, v: unknown) {
    seenThis = this;
    if (Array.isArray(this)) this.length = 0;
    received.push(`first:${String(v)}`);
  });
  mem.endpoint.onMessage(function (this: unknown, v: unknown) {
    received.push(`second:${String(v)}`);
  });
  mem.emitMessage('one');
  mem.emitMessage('two');
  assert.equal(seenThis, undefined);
  assert.deepEqual(received, ['first:one', 'second:one', 'first:two', 'second:two']);
  await mem.endpoint.terminate();
});

test('built dist/ bundle contains zero node: specifiers in browser-reachable output', async () => {
  const { readdirSync, readFileSync, statSync } = await import('node:fs');
  const { join, resolve } = await import('node:path');
  const distRoot = resolve('dist');
  const walk = (dir: string): string[] => {
    const files: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) files.push(...walk(full));
      else if (full.endsWith('.mjs') || full.endsWith('.js')) files.push(full);
    }
    return files;
  };
  const builtFiles = walk(distRoot);
  assert.ok(builtFiles.length > 0);
  for (const file of builtFiles) {
    const text = readFileSync(file, 'utf8');
    assert.equal(/\bnode:/.test(text), false, `found forbidden node: specifier in ${file}`);
  }
});

test('validateObservation spread-clone fast path blocks Symbol getters, non-enumerable getters, mid-walk parent mutation, and preserves DFS error order', async () => {
  let getterHits = 0;

  // 1. Own enumerable Symbol getter on fields & nested object must never run and Symbols must be stripped.
  const sym = Symbol('secret');
  const fieldsWithSym: Record<PropertyKey, unknown> = { a: 1, nested: { b: 2 } };
  Object.defineProperty(fieldsWithSym, sym, {
    enumerable: true,
    get() {
      getterHits++;
      return 'boom';
    },
  });
  Object.defineProperty(fieldsWithSym.nested as object, sym, {
    enumerable: true,
    get() {
      getterHits++;
      return 'boom-nested';
    },
  });
  const rSym = validateObservation({ schema: 'a.v1', view: 'player', fields: fieldsWithSym });
  assert.equal(rSym.ok, true);
  if (rSym.ok) {
    assert.equal(Object.getOwnPropertySymbols(rSym.value.fields).length, 0);
    assert.equal(Object.getOwnPropertySymbols(rSym.value.fields.nested as object).length, 0);
    assert.deepEqual(rSym.value.fields, { a: 1, nested: { b: 2 } });
  }

  // 2. Non-enumerable getter on fields & nested object must never run and must not appear in clone.
  const fieldsWithHidden: Record<string, unknown> = { x: 3 };
  Object.defineProperty(fieldsWithHidden, 'hidden', {
    enumerable: false,
    get() {
      getterHits++;
      return 99;
    },
  });
  const rHidden = validateObservation({ schema: 'a.v1', view: 'player', fields: fieldsWithHidden });
  assert.equal(rHidden.ok, true);
  if (rHidden.ok) {
    assert.deepEqual(Object.getOwnPropertyNames(rHidden.value.fields), ['x']);
  }

  // 3. Child Proxy mutating parent rawFields mid-walk cannot poison snapshotted clone or trigger new getter.
  const parentFields: Record<string, unknown> = { safe: 7 };
  const mutatingChild = new Proxy(
    { ok: 1 },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'ok') {
          Object.defineProperty(parentFields, 'safe', {
            configurable: true,
            enumerable: true,
            get() {
              getterHits++;
              return new Uint8Array(8);
            },
          });
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );
  parentFields.child = mutatingChild;
  const rMut = validateObservation({ schema: 'a.v1', view: 'player', fields: parentFields });
  assert.equal(rMut.ok, true);
  if (rMut.ok) {
    assert.equal(rMut.value.fields.safe, 7);
    assert.deepEqual(rMut.value.fields.child, { ok: 1 });
  }

  // 4. Exact depth-first error order preserved when both a nested child and a later sibling are invalid.
  const rOrder = validateObservation({
    schema: 'a.v1',
    view: 'player',
    fields: { nested: { bad: Number.NaN }, after: Number.POSITIVE_INFINITY },
  });
  assert.equal(rOrder.ok, false);
  if (!rOrder.ok) assert.equal(rOrder.reason, 'fields.nested.bad must be a finite number');

  // 5. Deeply nested error path stays immune to Array.prototype[1] throwing getter.
  Object.defineProperty(Array.prototype, 1, {
    configurable: true,
    get() {
      getterHits++;
      throw new Error('Array.prototype[1] touched');
    },
  });
  try {
    const rDeep = validateObservation({
      schema: 'a.v1',
      view: 'player',
      fields: { outer: [{ inner: Number.NaN }] },
    });
    assert.equal(rDeep.ok, false);
    if (!rDeep.ok) assert.equal(rDeep.reason, 'fields.outer[0].inner must be a finite number');
  } finally {
    delete (Array.prototype as Record<number, unknown>)[1];
  }

  // 6. Provider dispatch fast path still prioritizes invalid-observation over schema-mismatch/view-mismatch
  // and defensively clones nested observations while rejecting nested getters/cycles.
  const provider = createBotControllerProvider({ clock: () => 0 });
  const receivedNested: unknown[] = [];
  const ep = createMemoryEndpoint(
    (msg) => {
      if (msg.kind === 'bot.step') receivedNested.push(msg.observation);
    },
    { clone: false },
  );
  provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA, view: 'player' });
  const invalidWrongSchema = provider.dispatch(0, {
    sourceFrame: 0,
    targetFrame: 0,
    observation: { schema: 'other.v1', view: 'public', fields: { bad: Number.NaN } },
  });
  assert.equal(invalidWrongSchema.ok, false);
  if (!invalidWrongSchema.ok) assert.equal(invalidWrongSchema.reason, 'invalid-observation');

  const nestedChild = { x: 1 };
  const nestedList = [nestedChild];
  const okNested = provider.dispatch(0, {
    sourceFrame: 0,
    targetFrame: 0,
    observation: { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { list: nestedList } },
  });
  assert.equal(okNested.ok, true);
  nestedChild.x = 999;
  nestedList.push({ x: 2 });
  assert.deepEqual(receivedNested, [
    { schema: LANE_PILOT_SCHEMA, view: 'player', fields: { list: [{ x: 1 }] } },
  ]);
  provider.collect(0, 0);

  const cyclicNested: Record<string, unknown> = {};
  cyclicNested.self = cyclicNested;
  const badCycle = provider.dispatch(0, {
    sourceFrame: 1,
    targetFrame: 1,
    observation: { schema: LANE_PILOT_SCHEMA, view: 'player', fields: cyclicNested },
  });
  assert.equal(badCycle.ok, false);
  if (!badCycle.ok) assert.equal(badCycle.reason, 'invalid-observation');
  await provider.close();

  assert.equal(getterHits, 0);
});

test('parseTape fast streaming scanner handles all InputSources, full axes, unsorted seats, empty tracks, and rejects malformed JSON strictly', () => {
  const allSources: readonly InputSource[] = [
    'bot',
    'neutral-timeout',
    'neutral-missing',
    'neutral-invalid',
    'neutral-disabled',
    'neutral-crashed',
    'neutral-unassigned',
  ];
  const rec = createInputRecorder();
  rec.record({
    seat: 0,
    frame: 0,
    generation: 1,
    pad: { buttons: 0xffffffff, lx: -32768, ly: 32767, cx: -12, cy: 34 },
    source: 'bot',
  });
  for (let i = 1; i < allSources.length; i++) {
    rec.record({
      seat: 0,
      frame: i,
      generation: 1,
      pad: NEUTRAL_PAD,
      source: allSources[i]!,
    });
  }
  rec.record({
    seat: 2,
    frame: 10,
    generation: 2,
    pad: { buttons: 3, lx: -50, ly: 25, cx: 0, cy: 0 },
    source: 'bot',
  });
  const orig = rec.exportTape();
  const canonical = serializeTape(orig);
  const parsed = parseTape(canonical);
  assert.equal(serializeTape(parsed), canonical);
  assert.equal(Object.isFrozen(parsed), true);
  assert.equal(Object.isFrozen(parsed.tracks[0]), true);
  assert.equal(Object.isFrozen(parsed.tracks[0]!.changes[0]), true);
  assert.equal(parsed.tracks[0]!.changes[1]!.pad, NEUTRAL_PAD);

  // Empty tracks tape
  const empty = parseTape('{"version":1,"tracks":[]}');
  assert.deepEqual(empty, { version: PROTOCOL_VERSION, tracks: [] });

  // Unsorted seats in canonical JSON still sort ascending
  const unsortedJson =
    '{"version":1,"tracks":[' +
    '{"seat":2,"firstFrame":0,"lastFrame":0,"changes":[{"seat":2,"frame":0,"generation":1,"pad":{"buttons":1,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]},' +
    '{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":2,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]}' +
    ']}';
  const sortedParsed = parseTape(unsortedJson);
  assert.deepEqual(
    sortedParsed.tracks.map((t) => t.seat),
    [0, 2],
  );

  // Pretty-printed JSON and -0 still work via fallback and normalize cleanly
  const pretty = JSON.stringify(orig, null, 2).replace('"lx": -50', '"lx": -0');
  const fromPretty = parseTape(pretty);
  assert.equal(Object.is(fromPretty.tracks[1]!.changes[0]!.pad.lx, 0), true);

  // Strict rejections (leading zero, trailing garbage, non-neutral fallback, out-of-range under strict controls, duplicate seat, non-increasing frame)
  assert.throws(() =>
    parseTape(
      '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":1,"changes":[{"seat":0,"frame":01,"generation":1,"pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]}]}',
    ),
  );
  assert.throws(() => parseTape(canonical + ' ' + '}'));
  assert.throws(() =>
    parseTape(
      '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":0,"lx":1,"ly":0,"cx":0,"cy":0},"source":"neutral-missing"}]}]}',
    ),
  );
  assert.throws(() => parseTape(canonical, DEFAULT_CONTROL_LIMITS)); // buttons 0xffffffff & lx -32768 exceed default limits
  assert.throws(() =>
    parseTape(
      '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]},{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]}]}',
    ),
  );
  assert.throws(() =>
    parseTape(
      '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":2,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"},{"seat":0,"frame":0,"generation":1,"pad":{"buttons":0,"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]}]}',
    ),
  );
});

test('reentrant callback during onMessage cannot mutate a newly dispatched pending decision (LLP 0010 D1)', async () => {
  let reenter = false;
  let provider!: ReturnType<typeof createBotControllerProvider>;
  const ep1 = createMemoryEndpoint(undefined, { clone: false });
  const ep2 = createMemoryEndpoint(undefined, { clone: false });

  provider = createBotControllerProvider({
    clock() {
      if (reenter) {
        reenter = false;
        // Synchronously collect frame 0 (neutral timeout), reassign seat 0 to ep2, and dispatch frame 1.
        const d0 = provider.collect(0, 0);
        assert.equal(d0.source, 'neutral-timeout');
        provider.assignSeat(0, { endpoint: ep2.endpoint, observationSchema: LANE_PILOT_SCHEMA });
        const disp = provider.dispatch(0, { sourceFrame: 1, targetFrame: 1, observation: trackObs() });
        assert.equal(disp.ok, true);
      }
      return 0;
    },
  });

  const { generation: gen1 } = provider.assignSeat(0, {
    endpoint: ep1.endpoint,
    observationSchema: LANE_PILOT_SCHEMA,
  });
  assert.equal(provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() }).ok, true);

  // Trigger ep1 reply whose clock() call collects frame 0, reassigns to ep2, and dispatches frame 1.
  reenter = true;
  ep1.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: gen1,
    targetFrame: 0,
    pad: { buttons: 7, lx: 40, ly: 0, cx: 0, cy: 0 },
  });

  // Frame 1 on ep2 MUST NOT receive ep1's pad (7, 40) — it has not replied yet, so it must time out neutral.
  const d1 = provider.collect(0, 1);
  assert.equal(d1.source, 'neutral-timeout');
  assert.deepEqual(d1.pad, NEUTRAL_PAD);

  // Also test same-generation reentrant collect + re-dispatch on frame 2 -> 3 without pendingPool aliasing.
  assert.equal(provider.dispatch(0, { sourceFrame: 2, targetFrame: 2, observation: trackObs() }).ok, true);
  let sameGenReenter = true;
  const gen2 = provider.seatInfo(0).generation;
  const proxyPad = new Proxy(
    { buttons: 9, lx: 15, ly: 0, cx: 0, cy: 0 },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (sameGenReenter && prop === 'buttons') {
          sameGenReenter = false;
          provider.collect(0, 2);
          provider.dispatch(0, { sourceFrame: 3, targetFrame: 3, observation: trackObs() });
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );
  ep2.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: gen2,
    targetFrame: 2,
    pad: proxyPad,
  });
  const d3 = provider.collect(0, 3);
  assert.equal(d3.source, 'neutral-timeout');
  assert.deepEqual(d3.pad, NEUTRAL_PAD);
  await provider.close();
});

test('reentrant 4-seat collectFrame does not throw when seat 0 bot.stop synchronously collects seat 1 or seat 0', async () => {
  const provider = createBotControllerProvider({ clock: () => 0, maxConsecutiveTimeouts: 1 });
  let stopTriggered = false;
  const ep0 = createMemoryEndpoint(
    (msg) => {
      if (msg.kind === 'bot.stop') {
        stopTriggered = true;
        // Reentrantly collect seat 1 AND seat 0 mid-collectFrame!
        const r1 = provider.collect(1, 0);
        assert.equal(r1.source, 'bot');
        const r0 = provider.collect(0, 0);
        assert.equal(r0.source, 'neutral-timeout');
        assert.equal(r0.replayed, true);
      }
    },
    { clone: false },
  );
  const eps = [
    ep0,
    createMemoryEndpoint(undefined, { clone: false }),
    createMemoryEndpoint(undefined, { clone: false }),
    createMemoryEndpoint(undefined, { clone: false }),
  ];
  const gens = eps.map((ep, seat) =>
    provider.assignSeat(seat as 0 | 1 | 2 | 3, {
      endpoint: ep.endpoint,
      observationSchema: LANE_PILOT_SCHEMA,
      maxConsecutiveTimeouts: 1,
    }).generation,
  );
  for (let s = 0; s < 4; s++) {
    assert.equal(provider.dispatch(s as 0 | 1 | 2 | 3, { sourceFrame: 0, targetFrame: 0, observation: trackObs() }).ok, true);
  }
  // Seats 1..3 reply normally; seat 0 times out and triggers bot.stop.
  for (let s = 1; s < 4; s++) {
    eps[s]!.emitMessage({
      version: PROTOCOL_VERSION,
      kind: 'bot.input',
      seat: s,
      generation: gens[s]!,
      targetFrame: 0,
      pad: { buttons: s, lx: s * 10, ly: 0, cx: 0, cy: 0 },
    });
  }

  const collected = provider.collectFrame(0);
  assert.equal(stopTriggered, true);
  assert.equal(collected.decisions.length, 4);
  assert.equal(collected.decisions[0]!.source, 'neutral-timeout');
  assert.equal(collected.decisions[1]!.source, 'bot');
  assert.equal(collected.decisions[1]!.replayed, true);
  assert.equal(collected.decisions[2]!.source, 'bot');
  assert.equal(collected.decisions[3]!.source, 'bot');
  await provider.close();
});

test('polluted Object.prototype.writable and Object.prototype.value cannot bypass descriptor checks or leak mutable objects', async () => {
  const leaked = { secret: 'mutable' };
  let getterHits = 0;
  // Build getter-bearing fixtures BEFORE polluting Object.prototype so Object.defineProperty itself succeeds.
  const obsWithGetter: Record<string, unknown> = {
    schema: LANE_PILOT_SCHEMA,
    view: 'player',
    fields: Object.defineProperty({}, 'x', {
      enumerable: true,
      get() {
        getterHits++;
        return 1;
      },
    }),
  };
  const getterPad = { lx: 0, ly: 0, cx: 0, cy: 0 };
  Object.defineProperty(getterPad, 'buttons', {
    enumerable: true,
    get() {
      getterHits++;
      return 1;
    },
  });
  const arrWithGetter: unknown[] = [1];
  Object.defineProperty(arrWithGetter, 0, {
    enumerable: true,
    get() {
      getterHits++;
      return 1;
    },
  });

  Object.defineProperty(Object.prototype, 'writable', { value: true, configurable: true });
  Object.defineProperty(Object.prototype, 'value', { value: leaked, configurable: true });
  try {
    const res = validateObservation(obsWithGetter);
    assert.equal(res.ok, false);
    assert.equal(getterHits, 0);

    // Provider dispatch fast path (validateObservationDirect) must also reject accessor fields.
    const provider = createBotControllerProvider({ clock: () => 0 });
    const ep = createMemoryEndpoint(undefined, { clone: false });
    const { generation } = provider.assignSeat(0, { endpoint: ep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
    const dRes = provider.dispatch(0, {
      sourceFrame: 0,
      targetFrame: 0,
      observation: obsWithGetter as unknown as BotObservation,
    });
    assert.equal(dRes.ok, false);
    assert.equal(dRes.reason, 'invalid-observation');
    assert.equal(getterHits, 0);

    // Valid dispatch followed by getter pad and getter envelope must be rejected cleanly.
    assert.equal(provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: trackObs() }).ok, true);
    ep.emitMessage({
      version: PROTOCOL_VERSION,
      kind: 'bot.input',
      seat: 0,
      generation,
      targetFrame: 0,
      pad: getterPad,
    });
    const d0 = provider.collect(0, 0);
    assert.equal(d0.source, 'neutral-invalid');
    assert.equal(getterHits, 0);

    // Array getter element under polluted Object.prototype must also reject.
    const arrRes = validateObservation({ schema: LANE_PILOT_SCHEMA, view: 'player', fields: { arr: arrWithGetter } });
    assert.equal(arrRes.ok, false);
    assert.equal(getterHits, 0);

    await provider.close();
  } finally {
    delete (Object.prototype as Record<string, unknown>).writable;
    delete (Object.prototype as Record<string, unknown>).value;
  }
});

test('assignSeat snapshots observationSchema once and dispatch snapshots request.observation once', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const received: unknown[] = [];
  const ep = createMemoryEndpoint(
    (msg) => {
      received.push(msg);
    },
    { clone: false },
  );
  let schemaReads = 0;
  const config = {
    endpoint: ep.endpoint,
    get observationSchema() {
      schemaReads++;
      return schemaReads === 1 ? LANE_PILOT_SCHEMA : 'invalid schema!!';
    },
  };
  provider.assignSeat(0, config);
  assert.equal(schemaReads, 1);
  assert.equal((received[0] as { observationSchema: string }).observationSchema, LANE_PILOT_SCHEMA);

  let obsReads = 0;
  const req = {
    sourceFrame: 0,
    targetFrame: 0,
    get observation() {
      obsReads++;
      if (obsReads > 1) throw new Error('observation getter read twice');
      return { schema: LANE_PILOT_SCHEMA, view: 'player' as const, fields: { nested: { a: 1 } } };
    },
  };
  const d = provider.dispatch(0, req);
  assert.equal(d.ok, true);
  assert.equal(obsReads, 1);
  await provider.close();
});

test('parseTape does not read inherited Object.prototype getters on malformed pads and worker-endpoint does not trigger Proxy getPrototypeOf trap', async () => {
  let protoButtonHits = 0;
  Object.defineProperty(Object.prototype, 'buttons', {
    configurable: true,
    get() {
      protoButtonHits++;
      return 1;
    },
  });
  try {
    assert.throws(
      () =>
        parseTape(
          '{"version":1,"tracks":[{"seat":0,"firstFrame":0,"lastFrame":0,"changes":[{"seat":0,"frame":0,"generation":1,"pad":{"lx":0,"ly":0,"cx":0,"cy":0},"source":"bot"}]}]}',
        ),
      /pad must contain exactly/,
    );
    assert.equal(protoButtonHits, 0);
  } finally {
    delete (Object.prototype as Record<string, unknown>).buttons;
  }

  let protoTraps = 0;
  const ep = createMemoryEndpoint(() => {}, { clone: true });
  const proxyPayload = new Proxy(
    { a: 1 },
    {
      getPrototypeOf(target) {
        protoTraps++;
        return Object.getPrototypeOf(target);
      },
    },
  );
  // structuredClone rejects Proxy with DataCloneError, and our fast clone must bail BEFORE touching getPrototypeOf.
  assert.throws(() => ep.emitMessage(proxyPayload));
  assert.equal(protoTraps, 0);
});

test('dispatch rejects stale old-schema attempt if seat is reassigned during observation validation', async () => {
  const provider = createBotControllerProvider({ clock: () => 100 });
  const ep1 = createMemoryEndpoint(() => {}, { clone: false });
  const ep2 = createMemoryEndpoint(
    (msg: any) => {
      if (msg?.kind === 'bot.step') {
        ep2.emitMessage({
          version: PROTOCOL_VERSION,
          kind: 'bot.input',
          seat: msg.seat,
          generation: msg.generation,
          targetFrame: msg.targetFrame,
          pad: { buttons: 2, lx: 0, ly: 0, cx: 0, cy: 0 },
        });
      }
    },
    { clone: false },
  );
  provider.assignSeat(0, { endpoint: ep1.endpoint, observationSchema: 'schema-v1', view: 'public' });

  let swapped = false;
  const trickyObs = new Proxy(
    { schema: 'schema-v1', view: 'public', fields: {} },
    {
      getOwnPropertyDescriptor(target, prop) {
        if (!swapped && prop === 'schema') {
          swapped = true;
          provider.assignSeat(0, { endpoint: ep2.endpoint, observationSchema: 'schema-v2', view: 'public' });
          const r2 = provider.dispatch(0, {
            sourceFrame: 1,
            targetFrame: 1,
            observation: { schema: 'schema-v2', view: 'public', fields: {} },
          });
          assert.equal(r2.ok, true);
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    },
  );

  // Even if validation finishes on the old schema, the stale dispatch must never overwrite ep2's accepted decision.
  const r1 = provider.dispatch(0, {
    sourceFrame: 1,
    targetFrame: 1,
    observation: trickyObs as unknown as BotObservation,
  });
  assert.equal(r1.ok, false);
  const collected = provider.collect(0, 1);
  assert.equal(collected.source, 'bot');
  assert.equal(collected.pad.buttons, 2);
  await provider.close();
});
