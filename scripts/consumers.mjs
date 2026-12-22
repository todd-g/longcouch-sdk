// Test the actual archives outside the repository. No links back into the SDK.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'lc-sdk-'));
const run = (cmd, args, cwd = dir) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const copy = name => copyFileSync(name, join(dir, name));
const manifest = JSON.parse(readFileSync('package.json'));
try {
  assert.equal(manifest.private, true);

  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir]));
  for (const file of ['LICENSE',
    ...Object.values(manifest.exports).map(path => path.slice(2))]) {
    assert.ok(packed.files.some(f => f.path === file), 'Missing ' + file);
  }
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}');
  run('npm', ['install', '--offline', '--ignore-scripts', '--no-fund', '--no-audit', './' + packed.filename]);
  mkdirSync(join(dir, 'examples'));
  for (const path of ['examples/lead-change.mjs', 'examples/consumer.mts', 'examples/first-pass.mjs',
    'examples/first-pass.test.mjs', 'examples/steer.mjs', 'examples/steer.test.mjs']) copy(path);
  run('node', ['--test', 'examples/first-pass.test.mjs', 'examples/steer.test.mjs']);
  run('node', ['examples/lead-change.mjs']);
  run('node', ['examples/consumer.mts']);
  run(resolve('node_modules/.bin/tsc'), ['--noEmit', '--strict', '--module', 'nodenext', '--target', 'es2022', 'examples/consumer.mts']);

} finally {
  rmSync(dir, { recursive: true, force: true });
}
