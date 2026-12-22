import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectedRoute, routeCounts, routeLabel } from './routes.mjs';
import { sanitize } from './metrics.mjs';
const pair = {
  type: 'candidate-pair',
  localCandidateId: 'l',
  remoteCandidateId: 'r',
  state: 'succeeded',
  nominated: true,
};
const report = () =>
  new Map([
    ['t', { type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', pair],
    ['l', { candidateType: 'host', address: 'private' }],
    ['r', { candidateType: 'srflx' }],
    ['unused', { candidateType: 'relay' }],
    ['backup', { ...pair, localCandidateId: 'unused' }],
  ]);
test('only selected pair counts, and relay on either endpoint matters', () => {
  assert.equal(selectedRoute(report()), 'direct');
  for (const id of ['l', 'r']) assert.equal(selectedRoute(report().set(id, { candidateType: 'relay' })), 'relay');
  const stats = report();
  stats.get('t').selectedCandidatePairId = 'backup';
  assert.equal(selectedRoute(stats), 'relay');
});
test('unavailable stats, ambiguous nominations and missing endpoints never mean direct', () => {
  assert.equal(selectedRoute(null), 'unknown');
  const stats = report();
  stats.delete('r');
  assert.equal(selectedRoute(stats), 'unknown');
  stats.delete('t');
  assert.equal(selectedRoute(stats), 'unknown');
  stats.delete('p');
  assert.equal(selectedRoute(stats), 'relay');
});
test('game and call route counts survive sanitization without network details', () => {
  const sample = sanitize({
    phase: 'play',
    address: 'private',
    candidateType: 'host',
    ...routeCounts('game', ['direct', 'direct', undefined]),
    ...routeCounts('call', ['relay']),
  });
  assert.deepEqual(sample, {
    phase: 'play',
    gameDirect: 2,
    gameUnknown: 1,
    gameRelay: 0,
    callDirect: 0,
    callRelay: 1,
    callUnknown: 0,
  });
  assert.equal(routeLabel(sample, 'game'), '2 direct · 1 unknown');
  assert.equal(routeLabel(sample, 'call'), 'TURN');
  assert.equal(routeLabel({}, 'game'), '—');
});
