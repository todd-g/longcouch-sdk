import assert from 'node:assert/strict';
import test from 'node:test';
import { playPlugin } from '@longcouch/sdk/plugins';
import firstPass from './first-pass.mjs';

const pass = (seq, by, roundStart = 0, kind = 'lead') => ({
  seq, frame: seq * 8, roundStart, event: { kind, by, on: null, n: null },
});
const race = {
  game: 'race', labels: ['Jo'],
  messages: [pass(1, null), pass(2, 1, 0, 'unknown'), pass(3, 0), pass(3, 0), pass(4, 1), pass(5, 1, 40)],
};

test('one banner each round, including a missing name', () => {
  const play = () => playPlugin(firstPass(), race);
  const { requests, stats } = play();
  assert.equal(stats.faults, 0);
  assert.deepEqual(requests.map(r => [r.type, r.request.text]), [
    ['banner', 'Jo takes the lead'], ['banner', 'Player 2 takes the lead'],
  ]);
  assert.deepEqual(requests, play().requests);
});
test('history rebuilds the latch without replaying an effect', () => {
  assert.deepEqual(playPlugin(firstPass(), race, 'history').requests, []);
  assert.deepEqual(playPlugin(firstPass(), race, 3).requests.map(r => r.request.frame), [40]);
});
