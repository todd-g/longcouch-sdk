import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Worker as NodeWorker } from 'node:worker_threads';
import {
  LANE_PILOT_SCHEMA,
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  createBotControllerProvider,
  createInputRecorder,
  createMemoryEndpoint,
  createNodeWorkerEndpoint,
  createWebWorkerEndpoint,
  type BotObservation,
  type HostToBotMessage,
  type MemoryEndpointContext,
} from './index.mts';

const obs = (): BotObservation => ({
  schema: LANE_PILOT_SCHEMA,
  view: 'player',
  fields: { lateralOffset: 0, headingError: 0, upcomingCurve: 0, speedRatio: 0.5, obstacleSide: 0, offTrack: false },
});
const step = (frame: number) => ({ sourceFrame: frame, targetFrame: frame, observation: obs() });
const input = (
  m: Extract<HostToBotMessage, { kind: 'bot.step' }>,
  pad = { buttons: 1, lx: 5, ly: 0, cx: 0, cy: 0 },
) => ({
  version: PROTOCOL_VERSION,
  kind: 'bot.input',
  seat: m.seat,
  generation: m.generation,
  targetFrame: m.targetFrame,
  pad,
});
const echoBot = (m: HostToBotMessage, ctx: MemoryEndpointContext) => {
  if (m.kind === 'bot.step') ctx.reply(input(m));
};

test('one endpoint cannot drive two seats; refusal leaves the first seat intact', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const mem = createMemoryEndpoint(echoBot);
  provider.assignSeat(0, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.throws(
    () => provider.assignSeat(1, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA }),
    /seat 0/,
  );
  // Re-binding to the same seat would terminate it in the detach first.
  assert.throws(() => provider.assignSeat(0, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA }));
  assert.equal(provider.seatInfo(1).status, 'unassigned');
  assert.equal(mem.isTerminated(), false);
  assert.equal(provider.dispatch(0, step(0)).ok, true);
  assert.equal(provider.collect(0, 0).source, 'bot');
  // Released endpoints are free again for bookkeeping purposes (it is terminated, so init fails as a crash).
  await provider.releaseSeat(0);
  provider.assignSeat(1, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.equal(provider.seatInfo(1).status, 'crashed');
  await provider.close();
});

test('a host collecting past an unanswered step still counts timeouts and disables a stuck bot', async () => {
  let now = 0;
  const provider = createBotControllerProvider({ clock: () => now, maxConsecutiveTimeouts: 3 });
  const silent = createMemoryEndpoint();
  provider.assignSeat(0, { endpoint: silent.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  for (let f = 0; f < 6; f += 2) {
    assert.equal(provider.dispatch(0, step(f)).ok, true);
    now += 50;
    // Skip collecting frame f; collect f+1 instead.
    const d = provider.collect(0, f + 1);
    assert.equal(d.source, 'neutral-missing');
    assert.equal(provider.recordedPad(0, f)?.source, 'neutral-missing');
  }
  const info = provider.seatInfo(0);
  assert.equal(info.status, 'disabled');
  assert.equal(info.disabledReason, 'timeout-limit');
  assert.equal(info.stats.timeouts, 3);
  assert.equal(silent.isTerminated(), true);
  await provider.close();
});

test('skipped invalid replies count toward the invalid streak; an accepted reply resets both streaks', async () => {
  const provider = createBotControllerProvider({ clock: () => 0, maxConsecutiveInvalid: 2 });
  let mode: 'bad' | 'good' = 'bad';
  const mem = createMemoryEndpoint((m, ctx) => {
    if (m.kind !== 'bot.step') return;
    ctx.reply(mode === 'bad' ? input(m, { buttons: 1, lx: 999, ly: 0, cx: 0, cy: 0 }) : input(m));
  });
  provider.assignSeat(0, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.dispatch(0, step(0));
  assert.equal(provider.collect(0, 0).source, 'neutral-invalid');
  assert.equal(provider.seatInfo(0).consecutiveInvalid, 1);
  mode = 'good';
  provider.dispatch(0, step(1));
  assert.equal(provider.collect(0, 1).source, 'bot');
  assert.equal(provider.seatInfo(0).consecutiveInvalid, 0);
  mode = 'bad';
  provider.dispatch(0, step(2));
  provider.collect(0, 2);
  provider.dispatch(0, step(4));
  provider.collect(0, 5); // skipped frame 4 with an invalid reply
  assert.equal(provider.seatInfo(0).status, 'disabled');
  assert.equal(provider.seatInfo(0).disabledReason, 'invalid-reply-limit');
  await provider.close();
});

test('late and duplicate replies never leak into a later frame or another seat', async () => {
  let now = 0;
  const provider = createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 10 });
  const steps: Extract<HostToBotMessage, { kind: 'bot.step' }>[] = [];
  const slow = createMemoryEndpoint((m) => {
    if (m.kind === 'bot.step') steps.push(m);
  });
  const fast = createMemoryEndpoint(echoBot);
  provider.assignSeat(0, { endpoint: slow.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(1, { endpoint: fast.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  provider.dispatch(0, step(0));
  provider.dispatch(1, step(0));
  now = 20;
  slow.emitMessage(input(steps[0]!)); // past deadline
  const f0 = provider.collectFrame(0, [0, 1]);
  assert.deepEqual(f0.pads[0], NEUTRAL_PAD);
  assert.equal(f0.decisions[0]!.source, 'neutral-timeout');
  assert.equal(f0.decisions[1]!.source, 'bot');

  provider.dispatch(0, step(1));
  provider.dispatch(1, step(1));
  slow.emitMessage(input(steps[0]!)); // frame-0 straggler while frame 1 is pending
  slow.emitMessage(input(steps[1]!));
  slow.emitMessage(input(steps[1]!, { buttons: 2, lx: 0, ly: 0, cx: 0, cy: 0 })); // duplicate, different pad
  const f1 = provider.collectFrame(1, [0, 1]);
  assert.equal(f1.decisions[0]!.source, 'bot');
  assert.equal(f1.pads[0]!.buttons, 1);
  const s0 = provider.seatInfo(0).stats;
  assert.equal(s0.lateReplies, 2);
  assert.equal(s0.staleFrames, 1);
  assert.equal(s0.duplicateReplies, 1);
  assert.deepEqual(provider.seatInfo(1).stats, {
    ...provider.seatInfo(1).stats,
    lateReplies: 0,
    duplicateReplies: 0,
    staleFrames: 0,
  });
  await provider.close();
});

test('a bot that crashes or closes while handling init or a step ends only its own seat', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const closesOnInit = createMemoryEndpoint((m, ctx) => {
    if (m.kind === 'bot.init') ctx.close(1);
  });
  const closesOnStep = createMemoryEndpoint((m, ctx) => {
    if (m.kind === 'bot.step') ctx.close(2);
  });
  const throwsOnStep = createMemoryEndpoint((m) => {
    if (m.kind === 'bot.step') throw new Error('bot blew up');
  });
  const healthy = createMemoryEndpoint(echoBot);
  provider.assignSeat(0, { endpoint: closesOnInit.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(1, { endpoint: closesOnStep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(2, { endpoint: throwsOnStep.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(3, { endpoint: healthy.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  assert.equal(provider.seatInfo(0).status, 'crashed');
  assert.equal(provider.seatInfo(0).disabledReason, 'exit-1');
  const r1 = provider.dispatch(1, step(0));
  assert.deepEqual([r1.ok, r1.ok ? null : r1.reason], [false, 'crashed']);
  const r2 = provider.dispatch(2, step(0));
  assert.deepEqual([r2.ok, r2.ok ? null : r2.reason], [false, 'post-failed']);
  assert.equal(provider.dispatch(3, step(0)).ok, true);
  const frame = provider.collectFrame(0);
  assert.deepEqual(
    frame.decisions.map((d) => d.source),
    ['neutral-crashed', 'neutral-crashed', 'neutral-crashed', 'bot'],
  );
  assert.equal(provider.seatInfo(3).status, 'active');
  await provider.close();
});

test('hostile messages and throwing endpoint hooks are contained to their seat', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const hostile = createMemoryEndpoint(undefined, { clone: false });
  const healthy = createMemoryEndpoint(echoBot);
  const subscribeThrows = createMemoryEndpoint();
  const badSubscribe = {
    ...subscribeThrows.endpoint,
    onClose() {
      throw new Error('cannot subscribe');
    },
  };
  provider.assignSeat(0, { endpoint: hostile.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(1, { endpoint: healthy.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(2, { endpoint: badSubscribe, observationSchema: LANE_PILOT_SCHEMA });
  assert.equal(provider.seatInfo(2).status, 'crashed');
  assert.equal(provider.seatInfo(2).disabledReason, 'subscribe-failed');
  assert.equal(subscribeThrows.listenerCount(), 0);

  provider.dispatch(0, step(0));
  provider.dispatch(1, step(0));
  const trap = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('trap');
      },
    },
  );
  assert.doesNotThrow(() => hostile.emitMessage(trap));
  const frame = provider.collectFrame(0, [0, 1]);
  assert.equal(frame.decisions[0]!.source, 'neutral-invalid');
  assert.equal(frame.decisions[1]!.source, 'bot');
  assert.equal(provider.seatInfo(0).stats.malformedMessages, 1);
  await provider.close();
});

test('endpoint listeners: a throwing subscriber does not starve the others', () => {
  const mem = createMemoryEndpoint();
  const seen: number[] = [];
  mem.endpoint.onMessage(() => {
    seen.push(1);
    throw new Error('first');
  });
  mem.endpoint.onMessage(() => seen.push(2));
  assert.throws(() => mem.emitMessage({}), /first/);
  assert.deepEqual(seen, [1, 2]);
});

test('node endpoint: refuses posts to an exited thread and keeps an error listener after terminate', async () => {
  const posted: HostToBotMessage[] = [];
  let threadId = 7;
  // Only the parts of Worker the endpoint touches; Object.create is untyped.
  const worker: NodeWorker = Object.create(EventEmitter.prototype, {
    threadId: { get: () => threadId },
    postMessage: { value: (message: HostToBotMessage) => posted.push(message) },
    terminate: { value: () => Promise.resolve(0) },
  });
  const endpoint = createNodeWorkerEndpoint(worker);
  const msg = { version: PROTOCOL_VERSION, kind: 'bot.stop', seat: 0, generation: 1, reason: 'x' } as const;
  endpoint.postMessage(msg);
  assert.equal(posted.length, 1);
  threadId = -1;
  assert.throws(() => endpoint.postMessage(msg), /exited/);
  await endpoint.terminate();
  assert.equal(worker.listenerCount('error') >= 1, true);
  assert.doesNotThrow(() => worker.emit('error', new Error('late')));
  assert.equal(worker.listenerCount('message'), 0);
});

test('web worker errors stay local only when the seat handles them', () => {
  const worker = Object.assign(new EventTarget(), { postMessage() {} });
  const endpoint = createWebWorkerEndpoint(worker);
  const fail = () => worker.dispatchEvent(new Event('error', { cancelable: true }));
  assert.equal(fail(), true, 'unobserved errors still reach the browser');
  let handled = 0;
  endpoint.onError?.(() => {
    handled++;
    endpoint.terminate?.();
  });
  assert.equal(fail(), false, 'the browser must not report a handled pilot fault as an uncaught page error');
  assert.equal(handled, 1);
  assert.equal(fail(), true, 'termination removed the listener');
  assert.equal(handled, 1);
});

test('detached endpoint stragglers are skipped before envelope parsing', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  let leaked: ((payload: unknown) => void) | null = null;
  const leaky = {
    postMessage() {},
    onMessage(handler: (payload: unknown) => void) {
      leaked = handler;
      return () => {};
    },
    terminate() {},
  };
  provider.assignSeat(0, { endpoint: leaky, observationSchema: LANE_PILOT_SCHEMA });
  await provider.releaseSeat(0);
  let inspected = 0;
  const trap = new Proxy(
    {},
    {
      getPrototypeOf() {
        inspected++;
        return Object.prototype;
      },
      ownKeys() {
        inspected++;
        return [];
      },
    },
  );
  leaked!(trap);
  assert.equal(inspected, 0, 'stale endpoint payload must not be inspected after release');
  assert.equal(provider.seatInfo(0).stats.staleGenerations, 1);
  await provider.close();
});

test('collectFrame handles mixed replayed/live seats and preserves invalid-frame behavior', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  // No assigned seats: omitted targetSeats returns empty frame without throwing.
  const empty = provider.collectFrame(-1);
  assert.deepEqual(empty.decisions, []);

  const pad = { buttons: 1, lx: 12, ly: 0, cx: 0, cy: 0 };
  const h0 = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: msg.generation, targetFrame: msg.targetFrame, pad });
    }
  });
  const h1 = createMemoryEndpoint((msg, ctx) => {
    if (msg.kind === 'bot.step') {
      ctx.reply({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 1, generation: msg.generation, targetFrame: msg.targetFrame, pad });
    }
  });
  provider.assignSeat(0, { endpoint: h0.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  provider.assignSeat(1, { endpoint: h1.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  assert.throws(() => provider.collectFrame(-1), /Invalid targetFrame/);

  const obs = { schema: LANE_PILOT_SCHEMA, view: 'player' as const, fields: { lateralOffset: 0 } };
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: obs });
  provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: obs });
  // Collect seat 0 individually, then collectFrame across all seats: seat 0 replays, seat 1 commits live.
  const d0 = provider.collect(0, 0);
  assert.equal(d0.replayed, false);
  const frame0 = provider.collectFrame(0);
  assert.equal(frame0.decisions.length, 2);
  assert.equal(frame0.decisions[0]!.replayed, true);
  assert.equal(frame0.decisions[1]!.replayed, false);
  assert.deepEqual(frame0.pads[0], pad);
  assert.deepEqual(frame0.pads[1], pad);
  await provider.close();
});

test('fast bot.input path preserves exact error classification for throwing envelope vs throwing pad proxy', async () => {
  const provider = createBotControllerProvider({ clock: () => 0 });
  const h0 = createMemoryEndpoint(undefined, { clone: false });
  const h1 = createMemoryEndpoint(undefined, { clone: false });
  const a0 = provider.assignSeat(0, { endpoint: h0.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  const a1 = provider.assignSeat(1, { endpoint: h1.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  const obs = { schema: LANE_PILOT_SCHEMA, view: 'player' as const, fields: { lateralOffset: 0 } };

  // Seat 0: throwing proxy as envelope -> malformedMessages (seat remains active)
  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: obs });
  const badEnvelope = new Proxy({}, { getPrototypeOf() { throw new Error('boom-env'); } });
  h0.emitMessage(badEnvelope);
  assert.equal(provider.seatInfo(0).status, 'active');
  assert.equal(provider.seatInfo(0).stats.malformedMessages, 1);
  const d0 = provider.collect(0, 0);
  assert.equal(d0.source, 'neutral-invalid');

  // Seat 1: valid matching bot.input envelope with throwing proxy pad -> host-handler-error crash on seat 1 only
  provider.dispatch(1, { sourceFrame: 0, targetFrame: 0, observation: obs });
  const badPad = new Proxy({}, { getPrototypeOf() { throw new Error('boom-pad'); } });
  h1.emitMessage({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 1,
    generation: a1.generation,
    targetFrame: 0,
    pad: badPad,
  });
  assert.equal(provider.seatInfo(1).status, 'crashed');
  assert.equal(provider.seatInfo(1).stats.crashes, 1);
  assert.equal(provider.seatInfo(0).status, 'active', 'seat 1 crash must stay isolated from seat 0');
  assert.equal(a0.generation, 1);
  await provider.close();
});

test('stale leaky endpoints across reassignment, pendingSlot reuse with waitForFrame, and getter-free fast path stay isolated', async () => {
  const provider = createBotControllerProvider({ clock: () => 0, defaultDeadlineMs: 10 });
  const obs = { schema: LANE_PILOT_SCHEMA, view: 'player' as const, fields: { lateralOffset: 0 } };

  const makeLeaky = () => {
    let listener: ((payload: unknown) => void) | null = null;
    return {
      endpoint: {
        postMessage() {},
        onMessage(fn: (payload: unknown) => void) {
          listener = fn;
          return () => {}; // deliberately ignores unsubscribe
        },
        terminate() {},
      },
      send: (payload: unknown) => listener?.(payload),
    };
  };

  const e1 = makeLeaky();
  const e2 = makeLeaky();
  const e3 = makeLeaky();
  const a1 = provider.assignSeat(0, { endpoint: e1.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  const a2 = provider.assignSeat(0, { endpoint: e2.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  const a3 = provider.assignSeat(1, { endpoint: e3.endpoint, observationSchema: LANE_PILOT_SCHEMA });

  provider.dispatch(0, { sourceFrame: 0, targetFrame: 0, observation: obs });
  // Leaky prior endpoint sends both old generation and forged new generation: both must be ignored!
  e1.send({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: a1.generation, targetFrame: 0, pad: { buttons: 2, lx: 20, ly: 0, cx: 0, cy: 0 } });
  e1.send({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: a2.generation, targetFrame: 0, pad: { buttons: 2, lx: 20, ly: 0, cx: 0, cy: 0 } });
  e2.send({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: a2.generation, targetFrame: 0, pad: { buttons: 4, lx: 30, ly: 0, cx: 0, cy: 0 } });
  assert.deepEqual(provider.collect(0, 0).pad, { buttons: 4, lx: 30, ly: 0, cx: 0, cy: 0 });
  assert.equal(provider.seatInfo(0).stats.staleGenerations, 2);

  // waitForFrame on [0, 1] while seat 0 is collected & re-dispatched (reusing pendingSlot) for frame 2.
  provider.dispatch(0, { sourceFrame: 1, targetFrame: 1, observation: obs });
  provider.dispatch(1, { sourceFrame: 1, targetFrame: 1, observation: obs });
  let resolved = false;
  const waiting = provider.waitForFrame(1, [0, 1]).then(() => {
    resolved = true;
  });
  provider.collect(0, 1);
  provider.dispatch(0, { sourceFrame: 2, targetFrame: 2, observation: obs });
  await Promise.resolve();
  assert.equal(resolved, false, 'waitForFrame must keep waiting for seat 1');
  e3.send({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 1, generation: a3.generation, targetFrame: 1, pad: { buttons: 1, lx: -10, ly: 0, cx: 0, cy: 0 } });
  await waiting;
  assert.equal(resolved, true);
  assert.deepEqual(provider.collect(1, 1).pad, { buttons: 1, lx: -10, ly: 0, cx: 0, cy: 0 });
  e2.send({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: a2.generation, targetFrame: 2, pad: { buttons: 1, lx: 50, ly: 0, cx: 0, cy: 0 } });
  assert.deepEqual(provider.collect(0, 2).pad, { buttons: 1, lx: 50, ly: 0, cx: 0, cy: 0 });

  // Getter on matching bot.input pad or envelope must never be invoked.
  let getterHits = 0;
  provider.dispatch(0, { sourceFrame: 3, targetFrame: 3, observation: obs });
  e2.send({
    version: PROTOCOL_VERSION,
    kind: 'bot.input',
    seat: 0,
    generation: a2.generation,
    targetFrame: 3,
    pad: {
      get buttons() {
        getterHits++;
        return 1;
      },
      lx: 0,
      ly: 0,
      cx: 0,
      cy: 0,
    },
  });
  assert.equal(getterHits, 0);
  assert.equal(provider.collect(0, 3).source, 'neutral-invalid');
  await provider.close();
});

test('an in-process reply cannot follow a seat into a new generation during pad validation', async () => {
  const p = createBotControllerProvider({ clock: () => 0 });
  const a = createMemoryEndpoint(undefined, { clone: false });
  const b = createMemoryEndpoint();
  p.assignSeat(0, { endpoint: a.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  p.dispatch(0, step(1));
  let reassign = true;
  const pad = new Proxy({ ...NEUTRAL_PAD, buttons: 128 }, {
    getPrototypeOf(target) {
      if (reassign) {
        reassign = false;
        p.assignSeat(0, { endpoint: b.endpoint, observationSchema: LANE_PILOT_SCHEMA });
        p.dispatch(0, step(2));
      }
      return Reflect.getPrototypeOf(target);
    },
  });
  a.emitMessage({ version: PROTOCOL_VERSION, kind: 'bot.input', seat: 0, generation: 1, targetFrame: 1, pad });
  assert.equal(reassign, false);
  assert.equal(p.collect(0, 2).source, 'neutral-timeout');
  await p.close();
});

test('JavaScript recorders can signal a missing pad with undefined', async () => {
  const recorder = createInputRecorder();
  const provider = createBotControllerProvider({
    clock: () => 0,
    recorder: {
      ...recorder,
      // Simulate a JS host using Map.get to look up recorded pads.
      padFor: (seat, frame) => recorder.padFor(seat, frame) ?? (undefined as unknown as null),
    },
  });
  const mem = createMemoryEndpoint(echoBot);
  provider.assignSeat(0, { endpoint: mem.endpoint, observationSchema: LANE_PILOT_SCHEMA });
  try {
    assert.deepEqual(provider.collect(0, 0).pad, NEUTRAL_PAD);
    const frame = provider.collectFrame(1);
    assert.equal(frame.decisions.length, 1);
    assert.deepEqual(frame.pads[0], NEUTRAL_PAD);
    assert.equal(recorder.has(0, 1), true);
  } finally {
    await provider.close();
  }
});
