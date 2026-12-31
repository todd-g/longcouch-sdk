import assert from 'node:assert/strict';
import test from 'node:test';
import { createMomentPlugins } from '../extensions/moments.mts';
import {
  HAPTIC_DEFAULT_WATCHDOG_MS,
  HAPTIC_MAX_PULSE_MS,
  HAPTIC_PRESETS,
  createGamepadHaptics,
  createRumblePakBridge,
  isDualRumbleSupported,
  resolveHapticPattern,
  type DualRumbleEffectParams,
  type GamepadLike,
  type HapticPresetName,
  type HapticPulse,
} from './haptics.mts';

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeClock(startMs = 1000) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();
  let totalScheduled = 0;
  let totalCleared = 0;

  return {
    now: () => currentMs,
    setTimeout(fn: () => void, ms: number): number {
      const id = nextId++;
      totalScheduled++;
      timers.set(id, { id, at: currentMs + Math.max(0, ms), fn, cleared: false });
      return id;
    },
    clearTimeout(handle: unknown): void {
      const id = handle as number;
      const entry = timers.get(id);
      if (entry) {
        entry.cleared = true;
        timers.delete(id);
        totalCleared++;
      }
    },
    advance(ms: number): void {
      const target = currentMs + ms;
      while (true) {
        let earliest: ScheduledTimer | null = null;
        for (const entry of timers.values()) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at || (entry.at === earliest.at && entry.id < earliest.id))) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        currentMs = earliest.at;
        timers.delete(earliest.id);
        if (!earliest.cleared) earliest.fn();
      }
      currentMs = target;
    },
    pendingCount: () => timers.size,
    totalScheduled: () => totalScheduled,
    totalCleared: () => totalCleared,
  };
}

interface MockPadRecord {
  readonly pad: GamepadLike;
  readonly plays: Array<{ time: number; type: string; params: DualRumbleEffectParams }>;
  resets: number;
}

function createMockPad(
  index: number,
  options: {
    clock?: { now: () => number };
    effects?: readonly string[];
    type?: string;
    connected?: boolean;
    withReset?: boolean;
    rejectPlay?: boolean;
    throwPlay?: boolean;
  } = {},
): MockPadRecord {
  const plays: Array<{ time: number; type: string; params: DualRumbleEffectParams }> = [];
  const record: MockPadRecord = {
    plays,
    resets: 0,
    pad: {
      index,
      id: `MockPad-${index}`,
      connected: options.connected ?? true,
      vibrationActuator: {
        ...(options.effects !== undefined ? { effects: options.effects } : {}),
        ...(options.type !== undefined ? { type: options.type } : {}),
        playEffect(type, params) {
          plays.push({ time: options.clock ? options.clock.now() : 0, type, params: { ...params } });
          if (options.throwPlay) throw new Error('sync actuator failure');
          if (options.rejectPlay) return Promise.reject(new Error('NotAllowedError'));
          return Promise.resolve('complete');
        },
        ...(options.withReset === false
          ? {}
          : {
              reset() {
                record.resets++;
                return Promise.resolve('complete');
              },
            }),
      },
    },
  };
  return record;
}

test('HAPTIC_PRESETS covers all required cues and is deeply frozen with bounded pulses', () => {
  const expected: readonly HapticPresetName[] = [
    'tap',
    'moment',
    'lead',
    'streak',
    'hit',
    'ko',
    'countdown',
    'win',
    'unlock',
    'achievement',
  ];

  assert.equal(Object.isFrozen(HAPTIC_PRESETS), true);
  for (const name of expected) {
    const pattern = HAPTIC_PRESETS[name];
    assert.ok(Array.isArray(pattern) && pattern.length >= 1, `preset ${name} must have >= 1 pulse`);
    assert.equal(Object.isFrozen(pattern), true, `preset ${name} array must be frozen`);
    for (const pulse of pattern) {
      assert.equal(Object.isFrozen(pulse), true, `pulse in ${name} must be frozen`);
      assert.ok(pulse.durationMs > 0 && pulse.durationMs <= HAPTIC_MAX_PULSE_MS);
      assert.ok(pulse.strongMagnitude >= 0 && pulse.strongMagnitude <= 1);
      assert.ok(pulse.weakMagnitude >= 0 && pulse.weakMagnitude <= 1);
      if (pulse.delayMs !== undefined) {
        assert.ok(pulse.delayMs >= 0 && pulse.delayMs <= HAPTIC_MAX_PULSE_MS);
      }
    }
  }
});

test('feature detection handles Chrome/Safari dual-rumble, Firefox missing actuator, unsupported effects, and rejections', async () => {
  const chromePad = createMockPad(0, { effects: ['dual-rumble'] });
  const legacyChromePad = createMockPad(1, { type: 'dual-rumble' });
  const firefoxPad: GamepadLike = { index: 0, id: 'FirefoxPad', connected: true };
  const triggerOnlyPad = createMockPad(0, { effects: ['trigger-rumble'] });
  const emptyEffectsPad = createMockPad(0, { effects: [] });
  const disconnectedPad = createMockPad(0, { effects: ['dual-rumble'], connected: false });

  assert.equal(isDualRumbleSupported(chromePad.pad), true);
  assert.equal(isDualRumbleSupported(legacyChromePad.pad), true);
  assert.equal(isDualRumbleSupported(firefoxPad), false);
  assert.equal(isDualRumbleSupported(triggerOnlyPad.pad), false);
  assert.equal(isDualRumbleSupported(emptyEffectsPad.pad), false);
  assert.equal(isDualRumbleSupported(disconnectedPad.pad), false);
  assert.equal(isDualRumbleSupported(null), false);

  // Firefox: no vibrationActuator -> graceful no-op, zero leaked timers even for multi-pulse presets.
  const clock = createFakeClock();
  const ffHaptics = createGamepadHaptics({
    getGamepads: () => [firefoxPad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(ffHaptics.play('win', 0), false);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(ffHaptics.stats().unsupportedCalls, 1);
  assert.equal(ffHaptics.stats().pulsesSent, 0);

  // Unsupported effect list: playEffect must NOT be invoked.
  const trigHaptics = createGamepadHaptics({
    getGamepads: () => [triggerOnlyPad.pad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(trigHaptics.play('hit', 0), false);
  assert.equal(triggerOnlyPad.plays.length, 0);
  assert.equal(trigHaptics.stats().unsupportedCalls, 1);

  // Rejected playEffect promise & sync throw must never throw or leak unhandled rejections.
  const rejectingPad = createMockPad(0, { effects: ['dual-rumble'], rejectPlay: true });
  const throwingPad = createMockPad(1, { effects: ['dual-rumble'], throwPlay: true });
  const errHaptics = createGamepadHaptics({
    getGamepads: () => [rejectingPad.pad, throwingPad.pad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(errHaptics.play('tap', 0), true);
  assert.equal(errHaptics.play('tap', 1), false);
  // Flush microtasks so the rejected promise handler runs cleanly.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errHaptics.stats().errors, 2);

  // Optional vibrate fallback when no dual-rumble gamepad is available.
  const vibrated: Array<number | number[]> = [];
  const mobileHaptics = createGamepadHaptics({
    getGamepads: () => [firefoxPad],
    vibrate: (pattern) => {
      vibrated.push(pattern);
      return true;
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(mobileHaptics.play('tap', 0), true);
  assert.deepEqual(vibrated, [HAPTIC_PRESETS.tap[0]!.durationMs]);
  mobileHaptics.stop(0);
  assert.deepEqual(vibrated, [HAPTIC_PRESETS.tap[0]!.durationMs, 0]);
});

test('preset resolution, custom overrides, unknown cue fallback, intensity scaling, enabled toggle, and clamping', () => {
  const clock = createFakeClock(500);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });

  const mutableCustom: Record<string, HapticPulse[]> = {
    tap: [{ durationMs: 77, strongMagnitude: 0.8, weakMagnitude: 0.6 }],
    boss: [{ durationMs: 5000, strongMagnitude: 2.5, weakMagnitude: -0.4 }],
  };

  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad],
    presets: mutableCustom,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  // Mutating caller object after init must not affect stored presets.
  mutableCustom.tap![0] = { durationMs: 999, strongMagnitude: 1, weakMagnitude: 1 };

  assert.equal(haptics.play('tap', 0), true);
  assert.equal(pad0.plays.length, 1);
  assert.deepEqual(pad0.plays[0]!.params, {
    startDelay: 0,
    duration: 77,
    strongMagnitude: 0.8,
    weakMagnitude: 0.6,
  });

  // Custom cue clamps duration <= 2000ms and magnitudes to [0, 1].
  assert.equal(haptics.play('boss', 0), true);
  assert.deepEqual(pad0.plays[1]!.params, {
    startDelay: 0,
    duration: HAPTIC_MAX_PULSE_MS,
    strongMagnitude: 1,
    weakMagnitude: 0,
  });

  // Unknown cue falls back to moment preset.
  assert.equal(haptics.play('not-a-real-cue', 0), true);
  assert.deepEqual(pad0.plays[2]!.params, {
    startDelay: 0,
    duration: HAPTIC_PRESETS.moment[0]!.durationMs,
    strongMagnitude: HAPTIC_PRESETS.moment[0]!.strongMagnitude,
    weakMagnitude: HAPTIC_PRESETS.moment[0]!.weakMagnitude,
  });

  // resolveHapticPattern standalone check.
  assert.deepEqual(resolveHapticPattern('unknown'), HAPTIC_PRESETS.moment);
  assert.deepEqual(resolveHapticPattern('KO'), HAPTIC_PRESETS.ko);

  // Intensity scaling & invalid intensity rejection.
  haptics.setIntensity(0.5);
  assert.equal(haptics.getIntensity(), 0.5);
  haptics.setIntensity(Number.NaN);
  assert.equal(haptics.getIntensity(), 0.5);
  assert.equal(haptics.play('hit', 0), true);
  assert.deepEqual(pad0.plays[3]!.params, {
    startDelay: 0,
    duration: HAPTIC_PRESETS.hit[0]!.durationMs,
    strongMagnitude: Math.round(HAPTIC_PRESETS.hit[0]!.strongMagnitude * 0.5 * 10000) / 10000,
    weakMagnitude: Math.round(HAPTIC_PRESETS.hit[0]!.weakMagnitude * 0.5 * 10000) / 10000,
  });

  // Invalid pulses and invalid seat values are safely ignored.
  assert.equal(haptics.playPulse({ durationMs: Number.NaN, strongMagnitude: 0.5, weakMagnitude: 0.5 }, 0), false);
  assert.equal(haptics.playPulse({ durationMs: -10, strongMagnitude: 0.5, weakMagnitude: 0.5 }, 0), false);
  assert.equal(haptics.playPulse({ durationMs: 50, strongMagnitude: Number.NaN, weakMagnitude: 0.5 }, 0), false);
  assert.equal(haptics.play('hit', -1), false);
  assert.equal(haptics.play('hit', 1.5), false);
  assert.equal(pad0.plays.length, 4);

  // setEnabled(false) suppresses playback and stops active actuators.
  haptics.setEnabled(false);
  assert.equal(haptics.isEnabled(), false);
  assert.equal(pad0.resets, 1);
  assert.equal(haptics.play('hit', 0), false);
  assert.equal(pad0.plays.length, 4);

  // Re-enabling allows playback again.
  haptics.setEnabled(true);
  assert.equal(haptics.play('hit', 0), true);
  assert.equal(pad0.plays.length, 5);
  assert.equal(haptics.stats().lastPulseAtMs, 500);
});

test('per-seat routing, broadcast, multi-pulse sequencing, preemption without leaked timers, stopAll, and close', () => {
  const clock = createFakeClock(0);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });
  const pad1 = createMockPad(1, { clock, effects: ['dual-rumble'], withReset: false });

  const seatMap = new Map<number, GamepadLike>([
    [0, pad0.pad],
    [1, pad1.pad],
  ]);

  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad, pad1.pad],
    gamepadForSeat: (seat) => seatMap.get(seat) ?? null,
    defaultSeats: [0, 1],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  // Seat 0 plays 3-pulse 'win' (t=0, t=65+50=115, t=115+65+55=235).
  assert.equal(haptics.play('win', 0), true);
  assert.equal(pad0.plays.length, 1);
  assert.equal(pad1.plays.length, 0);
  assert.equal(clock.pendingCount(), 2);

  // Seat 1 plays 2-pulse 'ko' (t=0, t=160+60=220).
  assert.equal(haptics.play('ko', 1), true);
  assert.equal(pad1.plays.length, 1);
  assert.equal(clock.pendingCount(), 3);

  // Preempt seat 0 at t=50 with a single 'tap': seat 0's 2 pending timers must be cleared,
  // while seat 1's pending timer at t=220 remains intact.
  clock.advance(50);
  assert.equal(haptics.play('tap', 0), true);
  assert.equal(pad0.plays.length, 2);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(haptics.stats().activeTimers, 1);

  // Advance past t=250: only seat 1's second 'ko' pulse fires at t=220.
  clock.advance(250);
  assert.equal(pad0.plays.length, 2);
  assert.equal(pad1.plays.length, 2);
  assert.equal(pad1.plays[1]!.time, 220);
  assert.equal(clock.pendingCount(), 0);

  // Broadcast (seat: null / undefined) hits both defaultSeats [0, 1].
  assert.equal(haptics.handleRequest({ kind: 'lead', seat: null, frame: 100 }), true);
  assert.equal(pad0.plays.length, 3);
  assert.equal(pad1.plays.length, 3);
  assert.equal(clock.pendingCount(), 2); // 1 delayed pulse per seat

  // stopAll cancels all pending timers and stops both actuators (reset for pad0, zero-pulse fallback for pad1).
  haptics.stopAll();
  assert.equal(clock.pendingCount(), 0);
  assert.equal(haptics.stats().activeTimers, 0);
  assert.equal(pad0.resets, 1);
  assert.equal(pad1.plays.length, 4);
  assert.deepEqual(pad1.plays[3]!.params, {
    startDelay: 0,
    duration: 0,
    strongMagnitude: 0,
    weakMagnitude: 0,
  });

  // close() clears pending timers, stops actuators, and ignores subsequent plays.
  assert.equal(haptics.play('streak', 0), true);
  assert.equal(clock.pendingCount(), 2);
  haptics.close();
  assert.equal(haptics.isClosed(), true);
  assert.equal(clock.pendingCount(), 0);
  assert.equal(pad0.resets, 2);
  assert.equal(haptics.play('hit', 0), false);
});

test('handleRequest plugs directly into createMomentPlugins onHaptic', () => {
  const clock = createFakeClock(100);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });
  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad],
    defaultSeats: [0],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const bus = createMomentPlugins({
    matchId: 'match-1',
    game: 'arena',
    onHaptic: haptics.handleRequest,
  });

  bus.register({
    id: 'haptic-plugin',
    onMoment(moment, ctx) {
      if (moment.kind === 'score') ctx.haptic('hit');
    },
  });

  // History delivery must NOT fire haptics.
  bus.receive({ seq: 1, frame: 10, roundStart: 10, event: { kind: 'score', by: 0, on: 1, n: 1 } }, 'history');
  assert.equal(pad0.plays.length, 0);

  // Live delivery fires 'hit' preset.
  bus.receive({ seq: 2, frame: 20, roundStart: 10, event: { kind: 'score', by: 0, on: 1, n: 2 } }, 'live');
  assert.equal(pad0.plays.length, 1);
  assert.equal(pad0.plays[0]!.params.duration, HAPTIC_PRESETS.hit[0]!.durationMs);

  bus.close();
  haptics.close();
});

test('createRumblePakBridge: binary on/off and multi-port independence', () => {
  const clock = createFakeClock(0);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });
  const pad1 = createMockPad(1, { clock, effects: ['dual-rumble'] });
  const pad2 = createMockPad(2, { clock, effects: ['dual-rumble'] });
  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad, pad1.pad, pad2.pad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const bridge = createRumblePakBridge({
    haptics,
    seats: [0, 1, 2],
    windowSize: 1,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  // Mask 0b1101 -> upper bit 3 ignored (not in seats), upper bits > 0x0F ignored.
  bridge.update(0xf5, { nowMs: 16 }); // 0xF5 & 0x0F = 0b0101 -> ports 0 and 2 ON, port 1 OFF
  assert.equal(pad0.plays.length, 1);
  assert.equal(pad1.plays.length, 0);
  assert.equal(pad2.plays.length, 1);
  assert.deepEqual(pad0.plays[0]!.params, { startDelay: 0, duration: 120, strongMagnitude: 1, weakMagnitude: 1 });
  assert.equal(bridge.stats().activeMask, 0b0101);
  assert.equal(bridge.stats().pulsesSent, 2);

  // Turn off port 0 while keeping port 2 ON -> only pad 0 stops, pad 2 continues.
  bridge.update(0b0100, { nowMs: 32 });
  assert.equal(pad0.resets, 1);
  assert.equal(pad1.resets, 0);
  assert.equal(pad2.resets, 0);
  assert.equal(pad2.plays.length, 2);
  assert.equal(bridge.stats().activeMask, 0b0100);

  // Turn off port 2 -> pad 2 stops, activeMask clears to 0, watchdog cleared.
  bridge.update(0b0000, { nowMs: 48 });
  assert.equal(pad2.resets, 1);
  assert.equal(bridge.stats().activeMask, 0);
  assert.equal(clock.pendingCount(), 0);

  bridge.close();
  haptics.close();
});

test('createRumblePakBridge: PWM duty-cycle smoothing maps continuous, pulsed, and off accurately', () => {
  const clock = createFakeClock(0);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });
  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const bridge = createRumblePakBridge({
    haptics,
    seats: [0],
    windowSize: 5,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  // 5 consecutive ON ticks -> ramps smoothly up to full continuous ON (strong=1, weak=1).
  for (let i = 0; i < 5; i++) {
    bridge.update(0b0001, { nowMs: (i + 1) * 16 });
  }
  assert.equal(pad0.plays.length, 5);
  assert.equal(pad0.plays[0]!.params.weakMagnitude, 0.2);
  assert.equal(pad0.plays[0]!.params.strongMagnitude, 0.04);
  assert.equal(pad0.plays[4]!.params.weakMagnitude, 1);
  assert.equal(pad0.plays[4]!.params.strongMagnitude, 1);

  // Reset and feed 60% PWM pattern [1, 0, 1, 0, 1]: duty = 3/5 = 0.6.
  bridge.reset();
  pad0.plays.length = 0;
  const pwm = [1, 0, 1, 0, 1];
  for (let i = 0; i < pwm.length; i++) {
    bridge.update(pwm[i]!, { nowMs: 200 + i * 16 });
  }
  const pulsed = pad0.plays[pad0.plays.length - 1]!.params;
  assert.equal(pulsed.weakMagnitude, 0.6);
  assert.equal(pulsed.strongMagnitude, 0.36);
  assert.ok(pulsed.weakMagnitude > 0 && pulsed.weakMagnitude < 1);
  assert.ok(pulsed.strongMagnitude > 0 && pulsed.strongMagnitude < 1);

  // 5 consecutive OFF ticks drain the window to 0 and call stop(0).
  const resetsBefore = pad0.resets;
  for (let i = 0; i < 5; i++) {
    bridge.update(0, { nowMs: 300 + i * 16 });
  }
  assert.equal(pad0.resets, resetsBefore + 1);
  assert.equal(bridge.stats().activeMask, 0);

  bridge.close();
  haptics.close();
});

test('createRumblePakBridge: suppresses rollback replays, immediately stops on pause, and enforces watchdog timeout', () => {
  const clock = createFakeClock(1000);
  const pad0 = createMockPad(0, { clock, effects: ['dual-rumble'] });
  const haptics = createGamepadHaptics({
    getGamepads: () => [pad0.pad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const bridge = createRumblePakBridge({
    haptics,
    seats: [0],
    windowSize: 4,
    watchdogMs: HAPTIC_DEFAULT_WATCHDOG_MS,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  // Rollback replay frames MUST NEVER vibrate or advance PWM state.
  bridge.update(0b0001, { isReplay: true, nowMs: 1000 });
  bridge.update(0b0001, { isReplay: true, nowMs: 1016 });
  assert.equal(pad0.plays.length, 0);
  assert.equal(bridge.stats().suppressedReplays, 2);
  assert.equal(bridge.stats().pulsesSent, 0);
  assert.equal(bridge.stats().activeMask, 0);
  assert.equal(clock.pendingCount(), 0);

  // Live tick activates motor and arms watchdog.
  bridge.update(0b0001, { nowMs: 1032 });
  assert.equal(pad0.plays.length, 1);
  assert.equal(bridge.stats().activeMask, 0b0001);
  assert.equal(clock.pendingCount(), 1);

  // Advance 200ms (< 250ms watchdog) and send another live tick -> resets watchdog, no stop yet.
  clock.advance(200);
  bridge.update(0b0001, { nowMs: clock.now() });
  assert.equal(pad0.resets, 0);
  assert.equal(bridge.stats().watchdogStops, 0);

  // Stall for 250ms with no live update -> watchdog fires and stops the stuck motor!
  clock.advance(250);
  assert.equal(pad0.resets, 1);
  assert.equal(bridge.stats().activeMask, 0);
  assert.equal(bridge.stats().watchdogStops, 1);
  assert.equal(clock.pendingCount(), 0);

  // Start rumbling again, then pause -> immediately stops even if mask is non-zero.
  bridge.update(0b0001, { nowMs: clock.now() });
  assert.equal(bridge.stats().activeMask, 0b0001);
  bridge.update(0b0001, { paused: true, nowMs: clock.now() + 16 });
  assert.equal(pad0.resets, 2);
  assert.equal(bridge.stats().activeMask, 0);
  assert.equal(clock.pendingCount(), 0);

  // Close stops active motors and prevents further updates.
  bridge.update(0b0001, { nowMs: clock.now() + 32 });
  assert.equal(bridge.stats().activeMask, 0b0001);
  bridge.close();
  assert.equal(bridge.isClosed(), true);
  assert.equal(pad0.resets, 3);
  assert.equal(bridge.stats().activeMask, 0);
  assert.equal(clock.pendingCount(), 0);

  const countBefore = pad0.plays.length;
  bridge.update(0b0001, { nowMs: clock.now() + 48 });
  assert.equal(pad0.plays.length, countBefore);
  haptics.close();
});

test('createRumblePakBridge: tracks unsupportedCalls accurately without double-counting disabled haptics', () => {
  const clock = createFakeClock(0);
  const firefoxPad: GamepadLike = { index: 0, id: 'FirefoxPad', connected: true };
  const haptics = createGamepadHaptics({
    getGamepads: () => [firefoxPad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const bridge = createRumblePakBridge({
    haptics,
    seats: [0],
    windowSize: 1,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  bridge.update(0b0001, { nowMs: 16 });
  assert.equal(bridge.stats().pulsesSent, 0);
  assert.equal(bridge.stats().unsupportedCalls, 1);

  // When haptics is disabled by user preference, do not count as unsupported.
  haptics.setEnabled(false);
  bridge.update(0b0001, { nowMs: 32 });
  assert.equal(bridge.stats().unsupportedCalls, 1);

  bridge.close();
  haptics.close();
});

test('createGamepadHaptics: synchronous mute stops subsequent seats, actuator throw falls back to vibrate, shared actuator dedups on single seat, explicit pad.index wins', () => {
  const clock = createFakeClock(0);

  // 1. Synchronous mute from seat 0 actuator stops seat 1 immediately on multi-seat play.
  let seat1Calls = 0;
  let seat1Resets = 0;
  let hapticsRef!: ReturnType<typeof createGamepadHaptics>;
  const pad0Mute: GamepadLike = {
    index: 0,
    connected: true,
    vibrationActuator: {
      effects: ['dual-rumble'],
      playEffect() {
        hapticsRef.setEnabled(false);
        return Promise.resolve('complete');
      },
      reset() {
        return Promise.resolve('complete');
      },
    },
  };
  const pad1Mute: GamepadLike = {
    index: 1,
    connected: true,
    vibrationActuator: {
      effects: ['dual-rumble'],
      playEffect() {
        seat1Calls++;
        return Promise.resolve('complete');
      },
      reset() {
        seat1Resets++;
        return Promise.resolve('complete');
      },
    },
  };
  hapticsRef = createGamepadHaptics({
    getGamepads: () => [pad0Mute, pad1Mute],
    defaultSeats: [0, 1],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  hapticsRef.play('tap');
  assert.equal(seat1Calls, 0);
  assert.equal(seat1Resets, 1);
  hapticsRef.close();

  // 2. Synchronous actuator throw on single-seat default path falls through to vibrate fallback.
  const vibrated: number[] = [];
  const throwingPad: GamepadLike = {
    index: 0,
    connected: true,
    vibrationActuator: {
      effects: ['dual-rumble'],
      playEffect() {
        throw new Error('hardware busy');
      },
    },
  };
  const hapticsFallback = createGamepadHaptics({
    getGamepads: () => [throwingPad],
    vibrate: (pattern) => {
      vibrated.push(typeof pattern === 'number' ? pattern : pattern[0] ?? 0);
      return true;
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(hapticsFallback.play('tap', 0), true);
  assert.equal(vibrated.length, 1);
  assert.equal(hapticsFallback.stats().errors, 1);
  assert.equal(hapticsFallback.stats().pulsesSent, 1);
  hapticsFallback.close();

  // 3. Single-seat multi-pad dispatch deduplicates shared vibrationActuator.
  let sharedCalls = 0;
  const sharedActuator = {
    effects: ['dual-rumble'],
    playEffect() {
      sharedCalls++;
      return Promise.resolve('complete');
    },
  };
  const padA: GamepadLike = { index: 0, connected: true, vibrationActuator: sharedActuator };
  const padB: GamepadLike = { index: 1, connected: true, vibrationActuator: sharedActuator };
  const hapticsDedup = createGamepadHaptics({
    getGamepads: () => [padA, padB],
    gamepadForSeat: () => [padA, padB],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(hapticsDedup.play('tap', 0), true);
  assert.equal(sharedCalls, 1);
  hapticsDedup.close();

  // 4. Explicit pad.index === 0 takes priority over positional rawPads[0] when rawPads[0].index is undefined.
  let positionalCalls = 0;
  let explicitCalls = 0;
  const positionalPad: GamepadLike = {
    connected: true,
    vibrationActuator: {
      effects: ['dual-rumble'],
      playEffect() {
        positionalCalls++;
        return Promise.resolve('complete');
      },
    },
  };
  const explicitPad: GamepadLike = {
    index: 0,
    connected: true,
    vibrationActuator: {
      effects: ['dual-rumble'],
      playEffect() {
        explicitCalls++;
        return Promise.resolve('complete');
      },
    },
  };
  const hapticsOrder = createGamepadHaptics({
    getGamepads: () => [positionalPad, explicitPad],
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  assert.equal(hapticsOrder.play('tap', 0), true);
  assert.equal(explicitCalls, 1);
  assert.equal(positionalCalls, 0);
  hapticsOrder.close();

  // 5. Shared throwing actuator is deduplicated BEFORE playEffect so it is attempted once and fallback fires at most once.
  let throwAttempts = 0;
  let sharedVibrateCalls = 0;
  const throwingSharedActuator = {
    effects: ['dual-rumble'],
    playEffect() {
      throwAttempts++;
      throw new Error('boom');
    },
  };
  const throwingPadA: GamepadLike = { index: 0, connected: true, vibrationActuator: throwingSharedActuator };
  const throwingPadB: GamepadLike = { index: 1, connected: true, vibrationActuator: throwingSharedActuator };
  const hapticsSharedThrow = createGamepadHaptics({
    defaultSeats: [0, 1],
    getGamepads: () => [throwingPadA, throwingPadB],
    gamepadForSeat: () => [throwingPadA, throwingPadB],
    vibrate: () => {
      sharedVibrateCalls++;
      return true;
    },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  hapticsSharedThrow.play('tap', null);
  assert.equal(throwAttempts, 1);
  assert.equal(sharedVibrateCalls, 1);
  hapticsSharedThrow.close();
});
