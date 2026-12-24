import assert from 'node:assert/strict';
import test from 'node:test';
import { raceLobby, startingDigest } from '../play/lobby.mjs';
import { GAME_GENRE_MAP } from './manifest.mts';
import {
  activeCheatIds,
  collectRamPatches,
  KSEG0_BASE,
  matchesModPack,
  RDRAM_SIZE,
  resolveActiveModPacks,
  validateModPack,
  validateRamPatch,
  type ModPack,
} from './mod-packs.mts';

const SYNTH_ROM_A = '00000000000000000000000000000000000000000000000000000000000000a1';
const SYNTH_ROM_B = '00000000000000000000000000000000000000000000000000000000000000b2';
const SYNTH_MEMORY_DIGEST = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeModPack(overrides: Partial<ModPack> = {}): ModPack {
  return {
    meta: {
      id: 'unlock.synth-tracks',
      name: 'Unlock Synthetic Tracks',
      summary: 'Unlocks all synthetic test courses on boot.',
      type: 'mod-pack',
      scope: { kind: 'games', games: ['synth-racer'] },
      defaultEnabled: true,
      tags: ['unlock', 'party'],
    },
    category: 'unlock',
    applyAt: 'boot',
    patches: [{ address: 0x000100, width: 1, value: 0xff }],
    ...overrides,
  };
}

test('validateModPack normalizes KSEG0 addresses, validates bounds/alignment, and deep-freezes', () => {
  const input = makeModPack({
    romHashes: [SYNTH_ROM_A, SYNTH_ROM_A],
    patches: [
      { address: 0x000000, width: 1, value: 0x00 },
      { address: RDRAM_SIZE - 1, width: 1, value: 0xff },
      { address: 0x000200, width: 2, value: 0x1234 },
      { address: RDRAM_SIZE - 2, width: 2, value: 0xffff },
      { address: KSEG0_BASE + 0x000300, width: 1, value: 0x42 },
      { address: KSEG0_BASE + 0x000402, width: 2, value: 0xabcd },
      { address: KSEG0_BASE + RDRAM_SIZE - 2, width: 2, value: 0x0001 },
    ],
  });

  const validated = validateModPack(input);

  // KSEG0 addresses normalized to 24-bit RDRAM offsets; duplicate ROM hashes deduplicated.
  assert.deepEqual(validated.romHashes, [SYNTH_ROM_A]);
  assert.deepEqual(validated.patches, [
    { address: 0x000000, width: 1, value: 0x00 },
    { address: 0x7fffff, width: 1, value: 0xff },
    { address: 0x000200, width: 2, value: 0x1234 },
    { address: 0x7ffffe, width: 2, value: 0xffff },
    { address: 0x000300, width: 1, value: 0x42 },
    { address: 0x000402, width: 2, value: 0xabcd },
    { address: 0x7ffffe, width: 2, value: 0x0001 },
  ]);

  // Mutating original input cannot mutate validated pack.
  (input.patches as Array<{ address: number; width: 1 | 2; value: number }>)[0]!.value = 0x99;
  (input.patches as Array<{ address: number; width: 1 | 2; value: number }>).push({
    address: 0x000500,
    width: 1,
    value: 1,
  });
  (input.romHashes as string[]).push(SYNTH_ROM_B);
  (input.meta.tags as string[]).push('tampered');
  if (input.meta.scope.kind === 'games') {
    (input.meta.scope.games as string[]).push('other-game');
  }

  assert.equal(validated.patches.length, 7);
  assert.equal(validated.patches[0]!.value, 0x00);
  assert.deepEqual(validated.romHashes, [SYNTH_ROM_A]);
  assert.deepEqual(validated.meta.tags, ['unlock', 'party']);
  assert.deepEqual(validated.meta.scope, { kind: 'games', games: ['synth-racer'] });

  // Returned pack and nested structures are frozen.
  assert.equal(Object.isFrozen(validated), true);
  assert.equal(Object.isFrozen(validated.meta), true);
  assert.equal(Object.isFrozen(validated.meta.scope), true);
  assert.equal(Object.isFrozen(validated.patches), true);
  assert.equal(Object.isFrozen(validated.patches[0]), true);
  assert.throws(() => {
    (validated.patches[0] as { value: number }).value = 1;
  }, TypeError);
});

test('validateModPack and validateRamPatch reject invalid addresses, alignment, widths, values, and metadata', () => {
  // Invalid addresses
  for (const address of [-1, RDRAM_SIZE, 0x7fffffff, KSEG0_BASE - 1, KSEG0_BASE + RDRAM_SIZE, 0xa0000000, 1.5, NaN, Infinity]) {
    assert.throws(() => validateRamPatch({ address, width: 1, value: 0 }), Error);
  }

  // Unaligned width-2 addresses (including 0x7FFFFF at end of RDRAM)
  for (const address of [0x000001, 0x000103, RDRAM_SIZE - 1, KSEG0_BASE + 0x000001, KSEG0_BASE + RDRAM_SIZE - 1]) {
    assert.throws(() => validateRamPatch({ address, width: 2, value: 0x1234 }), RangeError);
  }

  // Invalid widths
  for (const width of [0, 3, 4, -1, 1.5, '1']) {
    assert.throws(() => validateRamPatch({ address: 0x000100, width: width as never, value: 0 }), TypeError);
  }

  // Out-of-range or non-integer values
  for (const bad of [
    { address: 0x000100, width: 1 as const, value: -1 },
    { address: 0x000100, width: 1 as const, value: 0x100 },
    { address: 0x000100, width: 1 as const, value: 1.5 },
    { address: 0x000100, width: 2 as const, value: -1 },
    { address: 0x000100, width: 2 as const, value: 0x10000 },
    { address: 0x000100, width: 2 as const, value: NaN },
  ]) {
    assert.throws(() => validateRamPatch(bad), Error);
  }

  // Empty patches
  assert.throws(() => validateModPack(makeModPack({ patches: [] })), TypeError);

  // Wrong extension type
  assert.throws(
    () =>
      validateModPack(
        makeModPack({
          meta: {
            id: 'plugin.not-a-mod',
            name: 'Not A Mod',
            summary: 'Moment plugin metadata passed to validateModPack.',
            type: 'moment-plugin',
            scope: { kind: 'all' },
          },
        }),
      ),
    TypeError,
  );

  // Invalid category or applyAt
  assert.throws(() => validateModPack(makeModPack({ category: 'cheat' as never })), TypeError);
  assert.throws(() => validateModPack(makeModPack({ applyAt: 'on-score' as never })), TypeError);

  // Invalid romHashes (empty, uppercase, non-hex, too short)
  assert.throws(() => validateModPack(makeModPack({ romHashes: [] })), TypeError);
  assert.throws(() => validateModPack(makeModPack({ romHashes: ['ABCDEF01'] })), TypeError);
  assert.throws(() => validateModPack(makeModPack({ romHashes: ['zzzzzzzz'] })), TypeError);
  assert.throws(() => validateModPack(makeModPack({ romHashes: ['1234'] })), TypeError);
});

test('matchesModPack enforces extension scope and optional ROM hash pins', () => {
  const unpinned = validateModPack(makeModPack());
  assert.equal(matchesModPack(unpinned, { game: 'synth-racer' }), true);
  assert.equal(matchesModPack(unpinned, { game: 'synth-racer', romHash: SYNTH_ROM_B }), true);
  assert.equal(matchesModPack(unpinned, { game: 'synth-arena' }), false);

  const pinned = validateModPack(makeModPack({ romHashes: [SYNTH_ROM_A] }));
  assert.equal(matchesModPack(pinned, { game: 'synth-racer', romHash: SYNTH_ROM_A }), true);
  // Case-insensitive runtime romHash comparison
  assert.equal(matchesModPack(pinned, { game: 'synth-racer', romHash: SYNTH_ROM_A.toUpperCase() }), true);
  // Wrong or missing romHash rejected
  assert.equal(matchesModPack(pinned, { game: 'synth-racer', romHash: SYNTH_ROM_B }), false);
  assert.equal(matchesModPack(pinned, { game: 'synth-racer' }), false);
  assert.equal(matchesModPack(pinned, { game: 'synth-arena', romHash: SYNTH_ROM_A }), false);

  // Genre scope matching using an existing genre entry dynamically from GAME_GENRE_MAP
  const [sampleGame, sampleGenre] = Object.entries(GAME_GENRE_MAP)[0]!;
  const genrePack = validateModPack(
    makeModPack({
      meta: {
        id: 'fix.genre-pacing',
        name: 'Genre Pacing Fix',
        summary: 'Applies to a whole genre.',
        type: 'mod-pack',
        scope: { kind: 'genre', genres: [sampleGenre] },
      },
      category: 'fix',
    }),
  );
  assert.equal(matchesModPack(genrePack, { game: sampleGame }), true);
  assert.equal(matchesModPack(genrePack, { game: 'unmapped-synth-game' }), false);
});

test('resolveActiveModPacks honors defaultEnabled, overrides, and deterministic sorting', () => {
  const packC = validateModPack(
    makeModPack({
      meta: {
        id: 'mutator.zeta-gravity',
        name: 'Zeta Gravity',
        summary: 'Opt-in low gravity mutator.',
        type: 'mod-pack',
        scope: { kind: 'games', games: ['synth-racer'] },
        defaultEnabled: false,
      },
      category: 'mutator',
      applyAt: 'every-frame',
    }),
  );
  const packA = validateModPack(
    makeModPack({
      meta: {
        id: 'fix.alpha-timer',
        name: 'Alpha Timer Fix',
        summary: 'Default-on timing fix.',
        type: 'mod-pack',
        scope: { kind: 'all' },
        defaultEnabled: true,
      },
      category: 'fix',
      applyAt: 'boot',
    }),
  );
  const packB = validateModPack(
    makeModPack({
      meta: {
        id: 'unlock.beta-roster',
        name: 'Beta Roster Unlock',
        summary: 'ROM-pinned default-on unlock.',
        type: 'mod-pack',
        scope: { kind: 'games', games: ['synth-racer'] },
        defaultEnabled: true,
      },
      romHashes: [SYNTH_ROM_A],
    }),
  );

  // Default resolution (unsorted input order -> sorted output)
  const defaults = resolveActiveModPacks([packC, packB, packA], null, {
    game: 'synth-racer',
    romHash: SYNTH_ROM_A,
  });
  assert.deepEqual(
    defaults.map((p) => p.meta.id),
    ['fix.alpha-timer', 'unlock.beta-roster'],
  );

  // Explicit overrides via plain record
  const overridden = resolveActiveModPacks(
    [packC, packB, packA],
    {
      'fix.alpha-timer': false,
      'mutator.zeta-gravity': true,
    },
    { game: 'synth-racer', romHash: SYNTH_ROM_A },
  );
  assert.deepEqual(
    overridden.map((p) => p.meta.id),
    ['mutator.zeta-gravity', 'unlock.beta-roster'],
  );

  // Explicit overrides via Map + ROM mismatch filters out packB even if selected
  const mapSelection = new Map<string, boolean>([
    ['unlock.beta-roster', true],
    ['mutator.zeta-gravity', true],
  ]);
  const wrongRom = resolveActiveModPacks([packC, packB, packA], mapSelection, {
    game: 'synth-racer',
    romHash: SYNTH_ROM_B,
  });
  assert.deepEqual(
    wrongRom.map((p) => p.meta.id),
    ['fix.alpha-timer', 'mutator.zeta-gravity'],
  );
});

test('collectRamPatches filters by mode and resolves (address, width) conflicts deterministically', () => {
  const packA = validateModPack(
    makeModPack({
      meta: {
        id: 'pack.alpha',
        name: 'Alpha Pack',
        summary: 'Writes shared address via KSEG0 and its own boot byte.',
        type: 'mod-pack',
        scope: { kind: 'all' },
      },
      applyAt: 'boot',
      patches: [
        { address: KSEG0_BASE + 0x000100, width: 2, value: 0x1111 },
        { address: 0x000100, width: 1, value: 0xaa }, // different width at same address -> preserved
        { address: 0x000200, width: 1, value: 0x10 },
      ],
    }),
  );

  const packB = validateModPack(
    makeModPack({
      meta: {
        id: 'pack.beta',
        name: 'Beta Pack',
        summary: 'Overrides shared (0x100, width 2) via 24-bit offset.',
        type: 'mod-pack',
        scope: { kind: 'all' },
      },
      applyAt: 'boot',
      patches: [
        { address: 0x000100, width: 2, value: 0x2222 },
        { address: 0x000300, width: 1, value: 0x20 },
      ],
    }),
  );

  const packFrame = validateModPack(
    makeModPack({
      meta: {
        id: 'pack.gamma-frame',
        name: 'Gamma Frame Pack',
        summary: 'Applies every frame.',
        type: 'mod-pack',
        scope: { kind: 'all' },
      },
      category: 'mutator',
      applyAt: 'every-frame',
      patches: [{ address: 0x000400, width: 2, value: 0x3333 }],
    }),
  );

  // Order-independence: [packB, packA] === [packA, packB], later ID (pack.beta) wins conflict.
  const bootAB = collectRamPatches([packA, packB, packFrame], 'boot');
  const bootBA = collectRamPatches([packFrame, packB, packA], 'boot');
  assert.deepEqual(bootAB, bootBA);
  assert.deepEqual(bootAB, [
    { address: 0x000100, width: 1, value: 0xaa },
    { address: 0x000200, width: 1, value: 0x10 },
    { address: 0x000100, width: 2, value: 0x2222 },
    { address: 0x000300, width: 1, value: 0x20 },
  ]);
  assert.equal(Object.isFrozen(bootAB), true);
  assert.equal(Object.isFrozen(bootAB[0]), true);

  // Every-frame filter
  const frameOnly = collectRamPatches([packA, packB, packFrame], 'every-frame');
  assert.deepEqual(frameOnly, [{ address: 0x000400, width: 2, value: 0x3333 }]);

  // All modes combined
  const allModes = collectRamPatches([packFrame, packB, packA]);
  assert.equal(allModes.length, 5);
  assert.deepEqual(allModes[4], { address: 0x000400, width: 2, value: 0x3333 });
});

test('activeCheatIds integrates with startingDigest and raceLobby to catch mismatched mod packs', async () => {
  const pack1 = validateModPack(
    makeModPack({
      meta: {
        id: 'unlock.all-cups',
        name: 'All Cups',
        summary: 'Synthetic cup unlock.',
        type: 'mod-pack',
        scope: { kind: 'games', games: ['synth-racer'] },
      },
    }),
  );
  const pack2 = validateModPack(
    makeModPack({
      meta: {
        id: 'mutator.double-speed',
        name: 'Double Speed',
        summary: 'Synthetic speed mutator.',
        type: 'mod-pack',
        scope: { kind: 'games', games: ['synth-racer'] },
      },
      category: 'mutator',
      applyAt: 'every-frame',
    }),
  );

  // Order-independent & deduplicated canonical IDs
  const idsHost = activeCheatIds([pack1, pack2, pack1]);
  const idsGuest = activeCheatIds([pack2, pack1]);
  assert.deepEqual(idsHost, ['mutator.double-speed', 'unlock.all-cups']);
  assert.deepEqual(idsHost, idsGuest);

  const hostDigest = await startingDigest(SYNTH_MEMORY_DIGEST, 2, idsHost);
  const guestMatchedDigest = await startingDigest(SYNTH_MEMORY_DIGEST, 2, idsGuest);
  const guestMismatchDigest = await startingDigest(SYNTH_MEMORY_DIGEST, 2, activeCheatIds([pack1]));
  const guestNoModsDigest = await startingDigest(SYNTH_MEMORY_DIGEST, 2, activeCheatIds([]));

  assert.equal(hostDigest, guestMatchedDigest);
  assert.notEqual(hostDigest, guestMismatchDigest);
  assert.notEqual(hostDigest, guestNoModsDigest);
  assert.notEqual(guestMismatchDigest, guestNoModsDigest);

  // Lobby accepts matching mod-pack digests and flags drift on mismatched mod-pack digests.
  const matchedLobby = raceLobby(2);
  matchedLobby.check(1, true);
  matchedLobby.check(2, true);
  assert.equal(matchedLobby.lock(), true);
  assert.equal(matchedLobby.loaded(1, hostDigest), 'waiting');
  assert.equal(matchedLobby.loaded(2, guestMatchedDigest), 'go');

  const driftLobby = raceLobby(2);
  driftLobby.check(1, true);
  driftLobby.check(2, true);
  assert.equal(driftLobby.lock(), true);
  assert.equal(driftLobby.loaded(1, hostDigest), 'waiting');
  assert.equal(driftLobby.loaded(2, guestMismatchDigest), 'drift');
});
