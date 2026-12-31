import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMomentPlugins } from '@longcouch/sdk/plugins';
import {
  cleanPictureAsks,
  pictureExtent,
  pictureSurface,
  pictureSurfaces,
  pixelHash,
  validPictureSurface,
} from './pictures.mts';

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

test('pixelHash computes standard 32-bit FNV-1a hex digest across Uint8Array, Uint8ClampedArray, unaligned views, and arrays', () => {
  assert.equal(pixelHash([]), '811c9dc5');
  assert.equal(pixelHash(new TextEncoder().encode('foobar')), 'bf9cf968');
  assert.equal(pixelHash(new Uint8Array([0xff, 0x80, 0x7f, 0x00])), '18b551bd');
  const ref = (bytes) => {
    let h = 2166136261;
    for (let i = 0; i < bytes.length; i++) h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
    return h.toString(16).padStart(8, '0');
  };
  for (let len = 0; len <= 19; len++) {
    const u8 = new Uint8Array(len);
    const u8c = new Uint8ClampedArray(len);
    const arr = new Array(len);
    for (let i = 0; i < len; i++) {
      const v = (i * 53 + 7) & 0xff;
      u8[i] = v;
      u8c[i] = v;
      arr[i] = v;
    }
    const expected = ref(u8);
    assert.equal(pixelHash(u8), expected, `Uint8Array length=${len}`);
    assert.equal(pixelHash(u8c), expected, `Uint8ClampedArray length=${len}`);
    assert.equal(pixelHash(arr), expected, `Array length=${len}`);
  }
  // Aligned 64x64 RGBA + unaligned subarray
  const big = new Uint8Array(64 * 64 * 4);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 17) & 0xff;
  const bigClamped = new Uint8ClampedArray(big);
  assert.equal(pixelHash(big), ref(big));
  assert.equal(pixelHash(bigClamped), ref(big));
  assert.equal(pixelHash(big.subarray(3, 100)), ref(big.subarray(3, 100)));
});

test('cleanPictureAsks, pictureExtent, and validPictureSurface enforce exact validation and edge semantics', () => {
  for (const s of pictureSurfaces()) {
    assert.equal(validPictureSurface(s), true, `listed surface ${s.id} must validate`);
    assert.equal(pictureSurface(s.id, s.game), s);
    assert.equal(pictureSurface(s.id, 'other-game'), null);
  }
  // cleanPictureAsks valid 1..4 asks and duplicate/boundary rejections
  const four = cleanPictureAsks([
    { surface: 'a0', show: 'video' },
    { surface: 'z9.slot-2', show: 'face', who: 'each' },
    { surface: '012345678901234567890123456789012345678901234567', show: 'video' }, // length 48
    { surface: 'mk64.signs', show: 'face' },
  ]);
  assert.equal(four?.length, 4);
  assert.ok(Object.isFrozen(four));
  for (const bad of [
    null,
    [],
    [{ surface: 'a', show: 'video' }], // too short (len 1)
    [{ surface: 'a'.repeat(49), show: 'video' }], // too long (len 49)
    [{ surface: '.abc', show: 'video' }], // invalid leading char
    [{ surface: 'Abc', show: 'video' }], // uppercase
    [{ surface: 'a_b', show: 'video' }], // underscore
    [{ surface: 'a0', show: 'video' }, { surface: 'a1', show: 'face' }, { surface: 'a0', show: 'face' }], // dup
    [{ surface: 'a0', show: 'video', who: 'leader' }],
    [
      { surface: 'a1', show: 'video' },
      { surface: 'a2', show: 'video' },
      { surface: 'a3', show: 'video' },
      { surface: 'a4', show: 'video' },
      { surface: 'a5', show: 'video' },
    ],
  ]) {
    assert.equal(cleanPictureAsks(bad), null);
  }

  // pictureExtent with multi-part, missing at, and NaN parity with Math.max
  assert.deepEqual(pictureExtent([]), [0, 0]);
  assert.deepEqual(pictureExtent([{ pixels: '00000000', size: [32, 64] }]), [32, 64]);
  assert.deepEqual(
    pictureExtent([
      { pixels: '00000000', size: [32, 64], at: [0, 0] },
      { pixels: '11111111', size: [32, 64], at: [32, 16] },
    ]),
    [64, 80],
  );
  const nanExtent = pictureExtent([
    { pixels: '00000000', size: [NaN, 16], at: [0, 0] },
    { pixels: '11111111', size: [32, 32], at: [0, 0] },
  ]);
  assert.ok(Number.isNaN(nanExtent[0]));
  assert.equal(nanExtent[1], 32);

  // validPictureSurface rejects duplicate textures in leader sign and uppercase hex
  assert.equal(
    validPictureSurface({
      id: 'mk64.dup-sign',
      game: 'mk64',
      per: 'leader',
      paint: [64, 64],
      keep: 0,
      textures: {
        sign: [
          { pixels: 'abcdef01', size: [32, 64], at: [0, 0] },
          { pixels: 'abcdef01', size: [32, 64], at: [32, 0] },
        ],
      },
    }),
    false,
  );
  assert.equal(
    validPictureSurface({
      id: 'mk64.upper-hex',
      game: 'mk64',
      per: 'character',
      paint: [64, 64],
      keep: 0,
      textures: { mario: [{ pixels: 'ABCDEF01', size: [32, 32] }] },
    }),
    false,
  );

  // Guard malformed textures, non-string screen, non-array texture lists, and sparse texture arrays.
  for (const badSurf of [
    null,
    { id: 'mk64.no-tex', game: 'mk64', per: 'character', paint: [64, 64], keep: 0, textures: undefined },
    { id: 'mk64.arr-tex', game: 'mk64', per: 'character', paint: [64, 64], keep: 0, textures: [] },
    { id: 'mk64.num-list', game: 'mk64', per: 'character', paint: [64, 64], keep: 0, textures: { luigi: 4 } },
    { id: 'mk64.obj-list', game: 'mk64', per: 'leader', paint: [64, 64], keep: 0, textures: { sign: {} } },
    {
      id: 'mk64.sparse-list',
      game: 'mk64',
      per: 'character',
      paint: [64, 64],
      keep: 0,
      // eslint-disable-next-line no-sparse-arrays
      textures: { mario: [, { pixels: 'abcdef01', size: [32, 32] }] },
    },
    {
      id: 'mk64.bad-screen',
      game: 'mk64',
      per: 'seat',
      paint: [64, 64],
      keep: 0,
      textures: {},
      screen: 123,
      pieces: { kind: 'r', grid: [2, 2], step: [32, 32], size: [32, 32] },
      places: { 2: [[0, 0], [64, 0]] },
    },
  ]) {
    assert.equal(validPictureSurface(badSurf), false, `expected invalid surface to fail cleanly: ${badSurf?.id}`);
  }
});

test('cleanPictureAsks stays immune to Array.prototype numeric accessors while enforcing deduplication', () => {
  let protoHits = 0;
  for (const idx of [0, 1]) {
    Object.defineProperty(Array.prototype, idx, {
      configurable: true,
      get() {
        protoHits++;
        return { surface: 'spoof.surface', show: 'video', who: 'each' };
      },
      set() {
        protoHits++;
        throw new Error(`Array.prototype[${idx}] setter invoked`);
      },
    });
  }
  try {
    const ok = cleanPictureAsks([
      { surface: 'mk64.results', show: 'video' },
      { surface: 'mk64.signs', show: 'face', who: 'each' },
    ]);
    assert.equal(ok?.length, 2);
    assert.deepEqual(ok, [
      { surface: 'mk64.results', show: 'video', who: 'each' },
      { surface: 'mk64.signs', show: 'face', who: 'each' },
    ]);
    assert.equal(
      cleanPictureAsks([
        { surface: 'mk64.results', show: 'video' },
        { surface: 'mk64.results', show: 'face' },
      ]),
      null,
    );
    // Sparse input must not read inherited numeric getters either.
    assert.equal(cleanPictureAsks(new Array(1)), null);
    assert.equal(protoHits, 0);
  } finally {
    delete Array.prototype[0];
    delete Array.prototype[1];
  }
});

test('validPictureSurface: malformed pieces.grid values return false without throwing', () => {
  const base = pictureSurface('mk64.results', 'mk64');
  assert.ok(base);
  const badGrid = {
    ...base,
    pieces: {
      ...base.pieces,
      grid: [{ toString: 1 }, 2],
    },
  };
  assert.equal(validPictureSurface(badGrid), false);
});

test('cleanPictureAsks 1-ask tuple cache preserves immutability and rejects invalid show/who on cached surfaces', () => {
  const first = cleanPictureAsks([{ surface: 'mk64.results', show: 'video' }]);
  const second = cleanPictureAsks([{ surface: 'mk64.results', show: 'video', who: 'each' }]);
  assert.ok(first && second);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
  assert.deepEqual(first, second);
  // Cached surface ID still rejects invalid show or who
  assert.equal(cleanPictureAsks([{ surface: 'mk64.results', show: 'invalid' }]), null);
  assert.equal(cleanPictureAsks([{ surface: 'mk64.results', show: 'video', who: 'leader' }]), null);
  assert.equal(cleanPictureAsks([{ surface: 'MK64.RESULTS', show: 'video' }]), null);
});

test('pixelHash ignores overridden .subarray(), subclassed Uint8Array, overridden length, and Proxies without leaking Wasm heap bytes', () => {
  // Larger than Wasm 128 KiB chunk size so chunked hashing is exercised.
  const size = 160_000;
  const bytesA = new Uint8Array(size);
  const bytesB = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    bytesA[i] = (i * 31 + 7) & 0xff;
    bytesB[i] = (i * 17 + 131) & 0xff;
  }
  const refA = pixelHash(Array.from(bytesA));
  const refB = pixelHash(Array.from(bytesB));
  assert.notEqual(refA, refB);
  // Prime Wasm heap with bytesA first.
  assert.equal(pixelHash(bytesA), refA);

  // Own overridden .subarray() returning empty array must NOT hash stale bytesA from Wasm memory!
  const spoofedSubarray = new Uint8Array(bytesB);
  spoofedSubarray.subarray = () => new Uint8Array(0);
  assert.equal(pixelHash(spoofedSubarray), refB);

  // Subclassed Uint8Array overriding .subarray() must still produce exact refB.
  class ExoticUint8Array extends Uint8Array {
    subarray() {
      return new Uint8Array(0);
    }
  }
  const exotic = new ExoticUint8Array(bytesB);
  assert.equal(pixelHash(exotic), refB);

  // Proxy wrapping a Uint8Array must fall back to scalar indexing and produce exact hash.
  const small = new Uint8Array(512);
  for (let i = 0; i < small.length; i++) small[i] = (i * 7 + 3) & 0xff;
  const smallRef = pixelHash(Array.from(small));
  const proxied = new Proxy(small, {
    get(target, prop) {
      return Reflect.get(target, prop, target);
    },
  });
  assert.equal(pixelHash(proxied), smallRef);

  // Overridden .length on a Uint8Array must not read past/mismatch actual length.
  const shortLen = new Uint8Array(small);
  Object.defineProperty(shortLen, 'length', { value: 64, configurable: true });
  assert.equal(pixelHash(shortLen), pixelHash(Array.from(small.subarray(0, 64))));
});
