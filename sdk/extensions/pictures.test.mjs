import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMomentPlugins } from '@longcouch/sdk/plugins';
import { pixelHash } from './pictures.mts';

test('face requests reach the host as frozen descriptions and unrecognized sources stay blocked', () => {
  const seen = [];
  const bus = createMomentPlugins({ matchId: 'test', game: 'test', onPictures: (r) => seen.push(r) });
  for (const show of ['face', 'unknown']) {
    bus.register({ id: show, pictures: [{ surface: 'test.heads', show }], onMoment() {} });
  }
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].asks, [{ surface: 'test.heads', show: 'face', who: 'each' }]);
  assert.ok(Object.isFrozen(seen[0].asks[0]));
  bus.close();
});

test('pixelHash computes standard 32-bit FNV-1a hex digest including empty and high-bit inputs', () => {
  assert.equal(pixelHash([]), '811c9dc5');
  assert.equal(pixelHash(new TextEncoder().encode('foobar')), 'bf9cf968');
  assert.equal(pixelHash(new Uint8Array([0xff, 0x80, 0x7f, 0x00])), '18b551bd');
});
