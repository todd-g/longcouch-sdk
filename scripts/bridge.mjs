import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const core = resolve(process.argv[2] ?? '../longcouch-64');
const dir = mkdtempSync(join(tmpdir(), 'lc-race-'));
const pack = cwd => {
  const [result] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', dir], { cwd }));
  return './' + result.filename;
};
try {
  const { cartridgeImage } = await import(pathToFileURL(join(core, 'sunset/cartridge.mjs')));
  writeFileSync(join(dir, 'race.bin'), cartridgeImage(readFileSync(join(core, 'sunset/out/four.elf'))));
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}');
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', pack(core), pack(process.cwd())],
    { cwd: dir, stdio: 'inherit' });
  for (const file of ['race.mjs', 'first-pass.mjs', 'steer.mjs']) copyFileSync(join('examples', file), join(dir, file));
  execFileSync(process.execPath, ['race.mjs'], { cwd: dir, stdio: 'inherit' });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
