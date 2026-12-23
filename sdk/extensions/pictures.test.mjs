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

test('pixelHash computes standard 32-bit FNV-1a hex digest including empty, tail, and high-bit inputs', () => {
  assert.equal(pixelHash([]), '811c9dc5');
  assert.equal(pixelHash(new TextEncoder().encode('foobar')), 'bf9cf968');
  assert.equal(pixelHash(new Uint8Array([0xff, 0x80, 0x7f, 0x00])), '18b551bd');
  // Verify unrolled 4-byte loop + tail matches reference scalar FNV-1a across lengths 0..9.
  const ref = (bytes) => {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  for (let len = 0; len <= 9; len++) {
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = (i * 53 + 7) & 0xff;
    assert.equal(pixelHash(bytes), ref(bytes), `length=${len}`);
  }
});
