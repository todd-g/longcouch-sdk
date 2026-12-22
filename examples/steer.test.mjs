import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBotControllerProvider, createReplayController, DEFAULT_CONTROL_LIMITS,
  NEUTRAL_PAD, serializeTape, parseTape,
} from '@longcouch/sdk/bots';
import { makeSteeringBot, steer, schema } from './steer.mjs';

test('steer toward center, clamp and release', () => {
  assert.equal(steer({ lateralOffset: 0.5 }, DEFAULT_CONTROL_LIMITS).lx, -40);
  assert.equal(steer({ lateralOffset: -2 }, DEFAULT_CONTROL_LIMITS).lx, 80);
  assert.deepEqual(steer({}, DEFAULT_CONTROL_LIMITS), NEUTRAL_PAD);
});
test('deadline fallback and accepted pads survive replay', async () => {
  let now = 0, calls = 0;
  const provider = createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 5 });
  const endpoint = makeSteeringBot((fields, controls) => ++calls === 2 ? null : steer(fields, controls));
  provider.assignSeat(1, { endpoint, observationSchema: schema });
  const decisions = [];
  try {
    for (let f = 0; f < 3; f++) {
      const observation = { schema, view: 'player', fields: { lateralOffset: 0.5 } };
      const input = { sourceFrame: f, targetFrame: f, observation };
      assert.ok(provider.dispatch(1, input).ok);
      if (f === 1) now += 6;
      decisions.push(provider.collect(1, f).pad);
      assert.equal(provider.dispatch(1, input).reason, 'already-recorded');
      assert.equal(provider.collect(1, f).replayed, true);
    }
    assert.deepEqual(decisions.map(p => p.lx), [-40, 0, -40]);
    assert.deepEqual(decisions[1], NEUTRAL_PAD);
    assert.equal(calls, 3);
    const replay = createReplayController(parseTape(serializeTape(provider.exportTape())));
    decisions.forEach((pad, f) => assert.deepEqual(replay.padFor(1, f).pad, pad));
  } finally {
    await provider.close();
  }
});
