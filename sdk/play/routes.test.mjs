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

test('selectedRoute gives transport precedence over earlier selected candidate-pairs and handles multi-transport relay', () => {
  // Selected relay candidate-pair appears BEFORE a transport selecting a direct pair: transport must win.
  const ordered = new Map([
    ['relay-pair', { type: 'candidate-pair', localCandidateId: 'rel', remoteCandidateId: 'r', selected: true }],
    ['direct-pair', { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', selected: false }],
    ['t1', { type: 'transport', selectedCandidatePairId: 'direct-pair' }],
    ['l', { candidateType: 'host' }],
    ['r', { candidateType: 'srflx' }],
    ['rel', { candidateType: 'relay' }],
  ]);
  assert.equal(selectedRoute(ordered), 'direct');

  // Multiple transports: one unknown + one relay -> relay.
  const multi = new Map([
    ['t1', { type: 'transport', selectedCandidatePairId: 'missing' }],
    ['t2', { type: 'transport', selectedCandidatePairId: 'relay-pair' }],
    ['relay-pair', { type: 'candidate-pair', localCandidateId: 'rel', remoteCandidateId: 'r' }],
    ['r', { candidateType: 'srflx' }],
    ['rel', { candidateType: 'relay' }],
  ]);
  assert.equal(selectedRoute(multi), 'relay');
});
