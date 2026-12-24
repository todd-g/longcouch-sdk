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

test('seeded differential oracle: selectedRoute and sampleCallReport match multi-pass reference classifier', async () => {
  const { sampleCallReport } = await import('./camera.mjs');
  const directKinds = new Set(['host', 'srflx', 'prflx']);
  const refSelectedRoute = (rep) => {
    if (!rep?.get || !rep.values) return 'unknown';
    const rows = [...rep.values()];
    const fromTransport = rows.filter((r) => r.type === 'transport' && r.selectedCandidatePairId).map((r) => rep.get(r.selectedCandidatePairId));
    const selected = fromTransport.length ? fromTransport : rows.filter((r) => r.type === 'candidate-pair' && r.selected === true);
    const nominated = selected.length ? selected : rows.filter((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
    const chosen = selected.length ? selected : nominated.length === 1 ? nominated : [];
    if (!chosen.length) return 'unknown';
    const routes = chosen.map((p) => {
      const kinds = [rep.get(p?.localCandidateId)?.candidateType, rep.get(p?.remoteCandidateId)?.candidateType];
      if (kinds.includes('relay')) return 'relay';
      return kinds.every((k) => directKinds.has(k)) ? 'direct' : 'unknown';
    });
    if (routes.includes('relay')) return 'relay';
    return routes.every((r) => r === 'direct') ? 'direct' : 'unknown';
  };

  const candKinds = ['host', 'srflx', 'prflx', 'relay', undefined];
  let s = 424242;
  const rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let trial = 0; trial < 60; trial++) {
    const entries = [];
    for (let i = 0; i < 4; i++) {
      entries.push(['c' + i, { type: 'local-candidate', id: 'c' + i, candidateType: candKinds[Math.floor(rng() * candKinds.length)] }]);
    }
    const nPairs = 1 + Math.floor(rng() * 4);
    for (let i = 0; i < nPairs; i++) {
      entries.push([
        'p' + i,
        {
          type: 'candidate-pair',
          id: 'p' + i,
          state: rng() < 0.7 ? 'succeeded' : 'in-progress',
          nominated: rng() < 0.5,
          selected: rng() < 0.35,
          localCandidateId: rng() < 0.85 ? 'c' + Math.floor(rng() * 4) : 'missing',
          remoteCandidateId: rng() < 0.85 ? 'c' + Math.floor(rng() * 4) : 'missing',
        },
      ]);
    }
    if (rng() < 0.7) {
      const nT = 1 + Math.floor(rng() * 2);
      for (let i = 0; i < nT; i++) {
        entries.push(['t' + i, { type: 'transport', selectedCandidatePairId: rng() < 0.8 ? 'p' + Math.floor(rng() * nPairs) : undefined }]);
      }
    }
    for (let i = entries.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [entries[i], entries[j]] = [entries[j], entries[i]];
    }
    const rep = new Map(entries);
    const expected = refSelectedRoute(rep);
    assert.equal(selectedRoute(rep), expected, `selectedRoute trial=${trial}`);
    assert.equal(sampleCallReport(rep, null, () => {}, () => {}), expected, `sampleCallReport trial=${trial}`);
  }
});

test('routeCounts and routeLabel handle call, game, custom keys, non-array iterables, and all mixed combinations', () => {
  assert.deepEqual(routeCounts('call', ['direct', 'relay', 'unknown', 'direct']), {
    callDirect: 2,
    callRelay: 1,
    callUnknown: 1,
  });
  assert.deepEqual(routeCounts('custom', new Set(['relay', 'direct'])), {
    customDirect: 1,
    customRelay: 1,
    customUnknown: 0,
  });
  for (const key of ['call', 'game', 'custom']) {
    assert.equal(routeLabel({}, key), '—');
    assert.equal(routeLabel({ [key + 'Direct']: 2 }, key), 'Direct');
    assert.equal(routeLabel({ [key + 'Relay']: 3 }, key), 'TURN');
    assert.equal(routeLabel({ [key + 'Unknown']: 1 }, key), '1 unknown');
    assert.equal(routeLabel({ [key + 'Direct']: 1, [key + 'Relay']: 2 }, key), '1 direct · 2 TURN');
    assert.equal(
      routeLabel({ [key + 'Direct']: 1, [key + 'Relay']: 2, [key + 'Unknown']: 3 }, key),
      '1 direct · 2 TURN · 3 unknown',
    );
  }
});
