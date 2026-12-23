// Lightweight deterministic fail-closed regression tests for scripts/bench.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SCENARIO_NAMES,
  compareRunBatches,
  parseOnlyFilter,
  parsePairsArg,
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
