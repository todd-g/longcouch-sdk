// Lightweight deterministic fail-closed regression tests for scripts/bench.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  SCENARIO_NAMES,
  auditE2eMatch4SeatWorkload,
  auditNetplayRecoveryContract,
  compareRunBatches,
  parseOnlyFilter,
  parsePairsArg,
  resolveBaselineDist,
  sumGcInWindow,
  validateCompareArgs,
  validateSingleArgs,
} from './bench.mjs';

test('parseOnlyFilter fails closed on empty, unknown, mixed, and malformed selections', () => {
  assert.deepEqual(parseOnlyFilter(undefined), [...SCENARIO_NAMES]);
  assert.deepEqual(parseOnlyFilter('--only=e2e.match4seat60hz,bots.replay.4seat'), [
    'bots.replay.4seat',
    'e2e.match4seat60hz',
  ]);
  for (const bad of [
    '--only=',
    '--only=nonexistent',
    '--only=e2e.match4seat60hz,typo',
    '--only=e2e.match4seat60hz,',
    '--only=,e2e.match4seat60hz',
    '--only= e2e.match4seat60hz',
  ]) {
    assert.throws(() => parseOnlyFilter(bad), `expected failure for ${bad}`);
  }
});

test('parsePairsArg and CLI arg validators reject invalid pair counts, missing paths, and unknown flags', () => {
  assert.equal(parsePairsArg(undefined), 5);
  assert.equal(parsePairsArg('--pairs=1'), 1);
  assert.equal(parsePairsArg('--pairs=7'), 7);
  for (const bad of ['--pairs=', '--pairs=0', '--pairs=-1', '--pairs=1.5', '--pairs=abc', '--pairs=NaN']) {
    assert.throws(() => parsePairsArg(bad), `expected failure for ${bad}`);
  }
  assert.throws(() => validateCompareArgs(['node', 'scripts/bench.mjs', '--compare', './dist']));
  assert.throws(() => validateCompareArgs(['node', 'scripts/bench.mjs', '--compare', '--pairs=1', './dist']));
  assert.throws(() => validateCompareArgs(['node', 'scripts/bench.mjs', '--compare', './dist', './dist', '--pair=3']));
  assert.throws(() => validateSingleArgs(['node', 'scripts/bench.mjs', '--json']));
  assert.throws(() => validateSingleArgs(['node', 'scripts/bench.mjs', './dist', '--bogus']));
});

test('compareRunBatches fails closed on missing/extra scenarios, missing hashes, and workload checksum mismatches', () => {
  const mk = (overrides = {}) => ({
    'a': { ms: 10, hash: 'deadbeef', gcCount: 0, gcMs: 0, ...overrides },
  });

  // Clean match passes
  const good = compareRunBatches([mk()], [mk({ ms: 8 })], ['a']);
  assert.equal(good.ok, true);
  assert.equal(good.rows[0].wins, 1);

  // Missing scenario in candidate fails closed
  assert.throws(() => compareRunBatches([mk()], [{}], ['a']), /missing required scenario/);
  // Extra unexpected scenario in candidate fails closed
  assert.throws(
    () => compareRunBatches([mk()], [{ a: mk().a, extra: mk().a }], ['a']),
    /unexpected extra scenario/,
  );
  // Missing or empty checksum hash MUST fail closed (never undefined === undefined => OK!)
  assert.throws(() => compareRunBatches([mk({ hash: undefined })], [mk({ hash: undefined })], ['a']), /checksum hash/);
  assert.throws(() => compareRunBatches([mk({ hash: '' })], [mk({ hash: '' })], ['a']), /checksum hash/);
  // Non-finite timing fails closed
  assert.throws(() => compareRunBatches([mk({ ms: NaN })], [mk()], ['a']), /invalid ms/);
  // Injected workload mismatch returns ok: false
  const diff = compareRunBatches([mk({ hash: '11111111' })], [mk({ hash: '22222222' })], ['a']);
  assert.equal(diff.ok, false);
  assert.equal(diff.rows[0].allMatch, false);
  // Intra-baseline non-determinism also returns ok: false
  const flaky = compareRunBatches([mk({ hash: '11111111' }), mk({ hash: '33333333' })], [mk({ hash: '11111111' }), mk({ hash: '11111111' })], ['a']);
  assert.equal(flaky.ok, false);

  // Legacy batches without cpuMs stay accepted with null CPU fields
  assert.equal(good.rows[0].bCpu, null);
  assert.equal(good.rows[0].cCpu, null);
  assert.equal(good.rows[0].cpuPct, null);

  // Valid cpuMs across all runs is aggregated
  const withCpu = compareRunBatches([mk({ cpuMs: 20 })], [mk({ cpuMs: 15 })], ['a']);
  assert.equal(withCpu.rows[0].bCpu, 20);
  assert.equal(withCpu.rows[0].cCpu, 15);
  assert.equal(withCpu.rows[0].cpuPct, -25);

  // Negative, non-finite, or non-numeric cpuMs fails closed
  for (const badCpu of [-0.1, -5, Number.NaN, Number.POSITIVE_INFINITY, '12', null]) {
    assert.throws(() => compareRunBatches([mk({ cpuMs: badCpu })], [mk({ cpuMs: 10 })], ['a']), /invalid cpuMs/);
    assert.throws(() => compareRunBatches([mk({ cpuMs: 10 })], [mk({ cpuMs: badCpu })], ['a']), /invalid cpuMs/);
  }
  // Inconsistently populated cpuMs across baseline/candidate or runs fails closed
  assert.throws(() => compareRunBatches([mk({ cpuMs: 10 })], [mk()], ['a']), /inconsistently populated cpuMs/);
  assert.throws(() => compareRunBatches([mk()], [mk({ cpuMs: 10 })], ['a']), /inconsistently populated cpuMs/);
  assert.throws(
    () => compareRunBatches([mk({ cpuMs: 10 }), mk()], [mk({ cpuMs: 10 }), mk({ cpuMs: 10 })], ['a']),
    /inconsistently populated cpuMs/,
  );
});

test('sumGcInWindow excludes pre-run and post-run manual GC events outside [t0, t1]', () => {
  const entries = [
    { startTime: 10.0, duration: 1.5 }, // pre-run manual gc()
    { startTime: 25.0, duration: 0.4 }, // inside [20, 40]
    { startTime: 35.5, duration: 0.8 }, // inside [20, 40]
    { startTime: 41.0, duration: 1.2 }, // post-run manual gc()
  ];
  assert.deepEqual(sumGcInWindow(entries, 20.0, 40.0), { gcCount: 2, gcMs: 1.2 });
  assert.deepEqual(sumGcInWindow(entries, 15.0, 19.0), { gcCount: 0, gcMs: 0 });
});

test('bench.mjs CLI fails closed with non-zero exit on invalid flags/selections and injected checksum mismatch', () => {
  const failCases = [
    ['scripts/bench.mjs', './dist', '--only=', '--json'],
    ['scripts/bench.mjs', './dist', '--only=nonexistent', '--json'],
    ['scripts/bench.mjs', './dist', '--only=plugins.pictures.pixelHash,typo', '--json'],
    ['scripts/bench.mjs', '--compare', './dist', './dist', '--pairs=0', '--only=plugins.pictures.pixelHash'],
    ['scripts/bench.mjs', '--compare', './dist', './dist', '--pairs=abc', '--only=plugins.pictures.pixelHash'],
    ['scripts/bench.mjs', '--compare', './dist', './dist', '--only=typo'],
    ['scripts/bench.mjs', '--compare', './dist'],
  ];
  for (const args of failCases) {
    const res = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.notEqual(res.status, 0, `expected non-zero exit for: ${args.join(' ')}`);
  }

  // Injected workload mismatch on a tiny scratch copy of dist: corrupt pixelHash in copy and verify --compare exits 1!
  const tmp = mkdtempSync(join(tmpdir(), 'lc-bench-mismatch-'));
  try {
    const badDist = join(tmp, 'dist');
    cpSync('./dist', badDist, { recursive: true });
    writeFileSync(join(tmp, 'package.json'), '{"type":"module"}\n');
    const picPath = join(badDist, 'extensions', 'pictures.mjs');
    const orig = readFileSync(picPath, 'utf8');
    writeFileSync(picPath, orig.replace('2166136261', '2166136262'));
    const res = spawnSync(
      process.execPath,
      ['scripts/bench.mjs', '--compare', './dist', badDist, '--pairs=1', '--only=plugins.pictures.pixelHash'],
      { encoding: 'utf8' },
    );
    assert.equal(res.status, 1, `expected exit 1 on checksum mismatch, got ${res.status}`);
    assert.match(res.stdout, /DIFF/);
    assert.match(res.stderr, /Semantic checksum mismatch/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('e2e.match4seat60hz untimed workload oracle proves bot dispatch/collect, seat-4 placement, grid/pack, delivery, and 8-frame rollbacks', async () => {
  // 2640 frames = 11 rollback cycles, including frame 2640 where kill (80), lead (110), and rollback (240) all coincide.
  const headAudit = await auditE2eMatch4SeatWorkload('./dist', { frames: 2640 });
  assert.equal(headAudit.frames, 2640);
  assert.equal(headAudit.stepCalls, 2640 + 11 * 8);
  assert.equal(headAudit.observerWatchCalls, 2640 / 8 + 11);
  assert.equal(headAudit.watchKillsEmitted, 2640 / 80 + 11);
  assert.equal(headAudit.rollbackTransitions, 11);
  assert.equal(headAudit.nonNeutralBotFrames, 2640);
  assert.deepEqual(headAudit.deliveredCounts, { 4: 2640, 2: 2640, 3: 2640 });
  assert.deepEqual(headAudit.readerStatus, { through: 2640, correctedPolls: 11, armed: true, pending: 0 });
  assert.equal(headAudit.confirmedEventCount, 2640 / 80 + 2640 / 110);
  assert.equal(headAudit.busStats.delivered, headAudit.confirmedEventCount);
  assert.equal(headAudit.busStats.faults, 0);
  assert.ok(headAudit.busStats.actions > 0);

  // Explicit trusted baseline differential check ONLY when LC_BENCH_BASELINE_DIST is set (no ambient /tmp fallback).
  const baselineDist = resolveBaselineDist(process.env.LC_BENCH_BASELINE_DIST);
  if (baselineDist !== null) {
    const baseAudit = await auditE2eMatch4SeatWorkload(baselineDist, { frames: 2640 });
    assert.deepEqual(headAudit, baseAudit);
  }

  // Also prove the actual timed e2e.match4seat60hz CLI scenario reaches all 75 rollbacks and 18000 confirmations.
  const run = spawnSync(
    process.execPath,
    ['scripts/bench.mjs', './dist', '--only=e2e.match4seat60hz', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, `e2e.match4seat60hz failed: ${run.stderr}`);
  const parsed = JSON.parse(run.stdout.trim());
  const e2e = parsed.results['e2e.match4seat60hz'];
  assert.deepEqual(e2e.extra.readerStatus, { through: 18000, correctedPolls: 75, armed: true, pending: 0 });
  assert.equal(e2e.extra.busStats.delivered, 240);
  assert.equal(e2e.extra.busStats.actions, 338);
  assert.equal(e2e.extra.busStats.faults, 0);
});

test('resolveBaselineDist has no ambient fallback and fails clearly when LC_BENCH_BASELINE_DIST is empty, missing, or broken', async () => {
  // No env var -> standalone mode (null), never falls back to /tmp.
  assert.equal(resolveBaselineDist(undefined), null);
  assert.equal(resolveBaselineDist('./dist'), resolve('./dist'));

  // Empty / whitespace / nonexistent paths fail closed with clear messages.
  assert.throws(() => resolveBaselineDist(''), /set but empty/);
  assert.throws(() => resolveBaselineDist('   '), /set but empty/);
  assert.throws(() => resolveBaselineDist('/nonexistent-lc-baseline-dir-dec23'), /does not exist/);

  // Incomplete or broken dist directory fails clearly.
  const tmp = mkdtempSync(join(tmpdir(), 'lc-bench-baseline-'));
  try {
    assert.throws(() => resolveBaselineDist(tmp), /missing required module/);
    cpSync('./dist', join(tmp, 'broken-dist'), { recursive: true });
    writeFileSync(join(tmp, 'package.json'), '{"type":"module"}\n');
    writeFileSync(join(tmp, 'broken-dist', 'events.mjs'), 'export const broken = (;\n');
    const resolvedBroken = resolveBaselineDist(join(tmp, 'broken-dist'));
    assert.equal(resolvedBroken, resolve(join(tmp, 'broken-dist')));
    await assert.rejects(() => auditE2eMatch4SeatWorkload(resolvedBroken, { frames: 240 }), SyntaxError);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('netplay public-API recovery oracle distinguishes connected backpressure from disconnect stale cursor vs valid checkpoint rejoin', async () => {
  const head = await auditNetplayRecoveryContract('./dist');
  assert.equal(head.backpressurePinnedFirst, 0);
  assert.equal(head.backpressureRetained, 250);
  assert.ok(head.firstAfterDisconnect > 100);
  assert.match(head.staleOldCursorError, /behind retained history/);
  assert.match(head.staleResetCursorError, /behind retained history/);
  assert.equal(head.checkpointFrame, 250);
  assert.deepEqual(head.finalReaders, { fast: 350, slow: 350, rejoiner: 350 });
  assert.deepEqual(head.compareAfterReseed, {
    compared: 0,
    mismatches: 0,
    fullChecks: 1,
    fullMismatch: 0,
  });

  const baselineDist = resolveBaselineDist(process.env.LC_BENCH_BASELINE_DIST);
  if (baselineDist !== null) {
    const base = await auditNetplayRecoveryContract(baselineDist);
    assert.deepEqual(head, base);
  }
});

test('e2e.match4seat60hz workload oracle fails closed on negative controls when meaningful work vanishes', async () => {
  const negativeControls = [
    ['neutral-bot', /Bot pad mismatch/],
    ['wrong-seat', /readGrid seat/],
    ['drop-delivery', /delivered rows/],
    ['corrupt-delivery', /seat 4 mismatch/],
    ['corrupt-packed', /Packed seat/],
    ['unreachable-rollback', /Rollback count mismatch/],
    ['skip-confirm', /Unexpected final readerStatus/],
    ['drop-dispatch', /Bot dispatch failed/],
  ];
  for (const [fault, pattern] of negativeControls) {
    await assert.rejects(
      () => auditE2eMatch4SeatWorkload('./dist', { frames: 720, fault }),
      pattern,
      `expected oracle to fail closed for negative control "${fault}"`,
    );
  }
});

test('new Round-2 and P1-F benchmark scenarios execute deterministically with valid hashes and CPU timings', () => {
  const newScenarios = [
    'bots.recorder.4seatHeavy',
    'bots.workerEndpoint.roundtrip',
    'plugins.pictures.surfacesAndAsks',
    'calls.lifecycle.churn',
    'haptics.rumbleAndPresets.60hz',
    'plugins.achievements.matchAndResults',
    'plugins.catalogAndModPacks.resolve',
  ];
  for (const name of newScenarios) {
    assert.ok(SCENARIO_NAMES.includes(name), `missing scenario ${name} in SCENARIO_NAMES`);
  }
  const onlyArg = `--only=${newScenarios.join(',')}`;
  const runA = spawnSync(process.execPath, ['--expose-gc', 'scripts/bench.mjs', './dist', onlyArg, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(runA.status, 0, `bench run A failed: ${runA.stderr}`);
  const runB = spawnSync(process.execPath, ['--expose-gc', 'scripts/bench.mjs', './dist', onlyArg, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(runB.status, 0, `bench run B failed: ${runB.stderr}`);
  const resA = JSON.parse(runA.stdout.trim()).results;
  const resB = JSON.parse(runB.stdout.trim()).results;
  for (const name of newScenarios) {
    assert.equal(typeof resA[name].hash, 'string');
    assert.ok(resA[name].hash.length > 0);
    assert.equal(resA[name].hash, resB[name].hash, `nondeterministic hash for ${name}`);
    assert.equal(typeof resA[name].cpuMs, 'number');
    assert.ok(Number.isFinite(resA[name].cpuMs) && resA[name].cpuMs >= 0);
  }
  const cmp = compareRunBatches([resA], [resB], newScenarios);
  assert.equal(cmp.ok, true);
  assert.equal(cmp.rows.length, newScenarios.length);
  for (const row of cmp.rows) {
    assert.equal(typeof row.bCpu, 'number');
    assert.equal(typeof row.cCpu, 'number');
  }
});
