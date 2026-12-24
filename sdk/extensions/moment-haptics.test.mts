import assert from 'node:assert/strict';
import test from 'node:test';
import { playPlugin } from './kit.mts';
import { createMomentHapticsPlugin } from './moment-haptics.mts';
import { createMomentPlugins, type HapticRequest } from './moments.mts';

test('moment-haptics maps standard moments with per-seat targeting and suppresses history', () => {
  const { requests, stats } = playPlugin(
    createMomentHapticsPlugin(),
    {
      game: 'football',
      messages: [
        // Historical tackle should stay silent.
        { seq: 1, frame: 60, roundStart: 10, event: { kind: 'tackle', by: 1, on: 0, n: null } },
        // Live tackle targets `on` (seat 0).
        { seq: 2, frame: 120, roundStart: 10, event: { kind: 'tackle', by: 1, on: 0, n: null } },
        // Live touchdown targets `by` (seat 1).
        { seq: 3, frame: 180, roundStart: 10, event: { kind: 'touchdown', by: 1, on: null, n: 6 } },
        // Unknown kind without haptic hint produces no request.
        { seq: 4, frame: 200, roundStart: 10, event: { kind: 'huddle', by: 0, on: null, n: null } },
      ],
    },
    1,
  );

  assert.equal(stats.faults, 0);
  assert.deepEqual(
    requests.map((r) => (r.type === 'haptic' ? [r.request.frame, r.request.kind, r.request.seat] : r.type)),
    [
      [120, 'hit', 0],
      [180, 'win', 1],
    ],
  );
});

test('moment-haptics honors explicit moment haptic hints and opt-out', () => {
  const seen: HapticRequest[] = [];
  const bus = createMomentPlugins({
    game: 'football',
    matchId: 'm-1',
    onHaptic: (req) => seen.push(req),
  });
  bus.register(createMomentHapticsPlugin());

  // String hint on custom moment targets `on` -> `by` -> broadcast.
  bus.receive({
    seq: 1,
    frame: 50,
    roundStart: 1,
    event: { kind: 'pancake-block', by: 0, on: 2, n: null, haptic: 'ko' },
  });
  // Object hint with explicit seat.
  bus.receive({
    seq: 2,
    frame: 70,
    roundStart: 1,
    event: { kind: 'audible', by: 0, on: null, n: null, haptic: { kind: 'tap', target: 3 } },
  });
  // Explicit `haptic: false` suppresses default mapping for `tackle`.
  bus.receive({
    seq: 3,
    frame: 90,
    roundStart: 1,
    event: { kind: 'tackle', by: 1, on: 0, n: null, haptic: false },
  });
  bus.close();

  assert.deepEqual(
    seen.map((r) => [r.frame, r.kind, r.seat]),
    [
      [50, 'ko', 2],
      [70, 'tap', 3],
    ],
  );
});
