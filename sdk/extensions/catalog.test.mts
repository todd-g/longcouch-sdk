import assert from 'node:assert/strict';
import test from 'node:test';
import { startingDigest } from '../play/lobby.mjs';
import {
  catalogEntryFromModPack,
  createExtensionCatalog,
  type CatalogEntryInput,
} from './catalog.mts';
import { validateModPack } from './mod-packs.mts';

const SYNTH_ROM_A = '00000000000000000000000000000000000000000000000000000000000000a1';
const SYNTH_ROM_B = '00000000000000000000000000000000000000000000000000000000000000b2';
const SYNTH_MEMORY_DIGEST = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function makeFixtureEntries(): CatalogEntryInput[] {
  const unlockPack = validateModPack({
    meta: {
      id: 'mod.unlock-tracks',
      name: 'Unlock Synthetic Tracks',
      summary: 'Unlocks all synthetic courses.',
      type: 'mod-pack',
      scope: { kind: 'games', games: ['synth-racer'] },
      defaultEnabled: true,
    },
    category: 'unlock',
    applyAt: 'boot',
    romHashes: [SYNTH_ROM_A],
    patches: [{ address: 0x000100, width: 1, value: 0x01 }],
  });

  const mutatorPack = validateModPack({
    meta: {
      id: 'mod.turbo-lap',
      name: 'Turbo Lap Mutator',
      summary: 'Optional speed mutator.',
      type: 'mod-pack',
      scope: { kind: 'games', games: ['synth-racer'] },
      defaultEnabled: false,
    },
    category: 'mutator',
    applyAt: 'every-frame',
    patches: [{ address: 0x000200, width: 2, value: 0x0200 }],
  });

  return [
    catalogEntryFromModPack(unlockPack),
    { meta: mutatorPack.meta, modPack: mutatorPack },
    {
      meta: {
        id: 'plugin.combo-banners',
        name: 'Combo Banners',
        summary: 'Shows live streak banners.',
        type: 'moment-plugin',
        scope: { kind: 'all' },
        defaultEnabled: true,
      },
      // Presentation plugin defaults to authority: 'local', lockDuringMatch: false
    },
    {
      meta: {
        id: 'plugin.host-spotlight',
        name: 'Host Spotlight',
        summary: 'Host-controlled room banner highlight.',
        type: 'moment-plugin',
        scope: { kind: 'games', games: ['synth-racer'] },
        defaultEnabled: false,
      },
      authority: 'host',
    },
    {
      meta: {
        id: 'result.podium-summary',
        name: 'Podium Summary',
        summary: 'Builds a post-match summary card.',
        type: 'result-plugin',
        scope: { kind: 'all' },
        defaultEnabled: true,
      },
    },
    {
      meta: {
        id: 'bot.practice-pacer',
        name: 'Practice Pacer Bot',
        summary: 'Fills an empty seat with a synthetic bot.',
        type: 'bot',
        scope: { kind: 'games', games: ['synth-racer'] },
        defaultEnabled: false,
      },
    },
    {
      meta: {
        id: 'botmod.gentle-catchup',
        name: 'Gentle Catchup',
        summary: 'Adjusts bot pacing smoothly.',
        type: 'bot-modifier',
        scope: { kind: 'games', games: ['synth-racer'] },
        defaultEnabled: false,
      },
    },
    {
      meta: {
        id: 'booth.finish-snap',
        name: 'Finish Snap',
        summary: 'Captures a local photo booth card on finish.',
        type: 'booth-mode',
        scope: { kind: 'games', games: ['synth-arena'] },
        defaultEnabled: true,
      },
    },
  ];
}

test('createExtensionCatalog validates policies, deduplicates IDs, and builds unified game view', () => {
  const entries = makeFixtureEntries();
  // Include a duplicate entry to verify deduplication on construction.
  const catalog = createExtensionCatalog([...entries, entries[0]!]);

  assert.equal(catalog.list().length, entries.length);
  assert.equal(Object.isFrozen(catalog.list()), true);

  // Derived policy fields
  const modEntry = catalog.get('mod.unlock-tracks')!;
  assert.equal(modEntry.affectsSync, true);
  assert.equal(modEntry.authority, 'host');
  assert.equal(modEntry.lockDuringMatch, true);

  const localPlugin = catalog.get('plugin.combo-banners')!;
  assert.equal(localPlugin.affectsSync, false);
  assert.equal(localPlugin.authority, 'local');
  assert.equal(localPlugin.lockDuringMatch, false);

  const hostPlugin = catalog.get('plugin.host-spotlight')!;
  assert.equal(hostPlugin.affectsSync, false);
  assert.equal(hostPlugin.authority, 'host');
  assert.equal(hostPlugin.lockDuringMatch, false);

  const botEntry = catalog.get('bot.practice-pacer')!;
  assert.equal(botEntry.affectsSync, false);
  assert.equal(botEntry.authority, 'host');

  const botModEntry = catalog.get('botmod.gentle-catchup')!;
  assert.equal(botModEntry.affectsSync, false);
  assert.equal(botModEntry.authority, 'host');

  // Unified game listing for synth-racer + SYNTH_ROM_A excludes synth-arena booth mode
  const view = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A });
  assert.deepEqual(
    view.entries.map((e) => e.id),
    [
      'bot.practice-pacer',
      'botmod.gentle-catchup',
      'mod.turbo-lap',
      'mod.unlock-tracks',
      'plugin.combo-banners',
      'plugin.host-spotlight',
      'result.podium-summary',
    ],
  );
  // Active defaults: mod.unlock-tracks, plugin.combo-banners, result.podium-summary
  assert.equal(view.activeCount, 3);
  assert.equal(view.defaultCount, 3);
  assert.equal(view.syncModCount, 1);

  const modView = view.entries.find((e) => e.id === 'mod.unlock-tracks')!;
  assert.equal(modView.enabled, true);
  assert.equal(modView.source, 'default');
  assert.equal(modView.locked, false);
  assert.equal(modView.category, 'unlock');

  // Wrong ROM hides ROM-pinned mod.unlock-tracks from forGame and activeModPacks
  const wrongRomView = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_B });
  assert.equal(wrongRomView.entries.some((e) => e.id === 'mod.unlock-tracks'), false);
  assert.equal(wrongRomView.syncModCount, 0);
  assert.deepEqual(catalog.activeCheatIds({ game: 'synth-racer', romHash: SYNTH_ROM_B }), []);

  // Policy validation rejections on construction
  assert.throws(
    () =>
      createExtensionCatalog([
        {
          meta: {
            id: 'mod.missing-pack',
            name: 'Missing Pack',
            summary: 'Mod pack without modPack payload.',
            type: 'mod-pack',
            scope: { kind: 'all' },
          },
        },
      ]),
    TypeError,
  );
  assert.throws(
    () =>
      createExtensionCatalog([
        {
          meta: {
            id: 'plugin.bad-sync',
            name: 'Bad Sync Plugin',
            summary: 'Presentation plugin claiming affectsSync.',
            type: 'moment-plugin',
            scope: { kind: 'all' },
          },
          affectsSync: true,
        },
      ]),
    TypeError,
  );
  assert.throws(
    () =>
      createExtensionCatalog([
        {
          meta: {
            id: 'bot.bad-local',
            name: 'Bad Local Bot',
            summary: 'Bot claiming local authority.',
            type: 'bot',
            scope: { kind: 'all' },
          },
          authority: 'local',
        },
      ]),
    TypeError,
  );
});

test('setEnabled enforces host-only and locked-during-match while allowing mid-match presentation toggles', () => {
  const catalog = createExtensionCatalog(makeFixtureEntries());

  // Unknown ID -> refused cleanly without throwing
  assert.deepEqual(catalog.setEnabled('does.not-exist', true, { role: 'host', matchRunning: false }), {
    ok: false,
    reason: 'unknown',
  });

  // Guest cannot toggle host-authority mod-pack or host-authority presentation plugin or bot
  assert.deepEqual(catalog.setEnabled('mod.turbo-lap', true, { role: 'guest', matchRunning: false }), {
    ok: false,
    reason: 'host-only',
  });
  assert.deepEqual(catalog.setEnabled('plugin.host-spotlight', true, { role: 'guest', matchRunning: false }), {
    ok: false,
    reason: 'host-only',
  });
  assert.deepEqual(catalog.setEnabled('bot.practice-pacer', true, { role: 'guest', matchRunning: false }), {
    ok: false,
    reason: 'host-only',
  });

  // Host toggles mod-pack in lobby -> succeeds; source flips from 'default' -> 'user'
  assert.deepEqual(catalog.setEnabled('mod.turbo-lap', true, { role: 'host', matchRunning: false }), {
    ok: true,
    changed: true,
  });
  // Redundant setEnabled -> changed: false
  assert.deepEqual(catalog.setEnabled('mod.turbo-lap', true, { role: 'host', matchRunning: false }), {
    ok: true,
    changed: false,
  });

  let view = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A });
  assert.equal(view.activeCount, 4);
  assert.equal(view.defaultCount, 3);
  assert.equal(view.syncModCount, 2);
  const turboState = view.entries.find((e) => e.id === 'mod.turbo-lap')!;
  assert.equal(turboState.enabled, true);
  assert.equal(turboState.source, 'user');

  // Host toggles default-on mod off -> defaultCount drops
  assert.deepEqual(catalog.setEnabled('mod.unlock-tracks', false, { role: 'host', matchRunning: false }), {
    ok: true,
    changed: true,
  });
  view = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A });
  assert.equal(view.activeCount, 3);
  assert.equal(view.defaultCount, 2);
  assert.equal(view.syncModCount, 1);

  // Mid-match: host CANNOT toggle mod-pack -> locked-during-match
  assert.deepEqual(catalog.setEnabled('mod.turbo-lap', false, { role: 'host', matchRunning: true }), {
    ok: false,
    reason: 'locked-during-match',
  });
  const liveHostView = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A, matchRunning: true, role: 'host' });
  assert.equal(liveHostView.entries.find((e) => e.id === 'mod.turbo-lap')!.locked, true);
  assert.equal(liveHostView.entries.find((e) => e.id === 'plugin.combo-banners')!.locked, false);
  assert.equal(liveHostView.entries.find((e) => e.id === 'plugin.host-spotlight')!.locked, false);

  const guestView = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A, matchRunning: false, role: 'guest' });
  assert.equal(guestView.entries.find((e) => e.id === 'mod.turbo-lap')!.locked, true);
  assert.equal(guestView.entries.find((e) => e.id === 'plugin.combo-banners')!.locked, false);

  // Mid-match: presentation plugins remain toggleable!
  assert.deepEqual(catalog.setEnabled('plugin.combo-banners', false, { role: 'guest', matchRunning: true }), {
    ok: true,
    changed: true,
  });
  assert.deepEqual(catalog.setEnabled('result.podium-summary', false, { role: 'guest', matchRunning: true }), {
    ok: true,
    changed: true,
  });
  assert.deepEqual(catalog.setEnabled('plugin.host-spotlight', true, { role: 'host', matchRunning: true }), {
    ok: true,
    changed: true,
  });

  // Scoped reset (local only) leaves host mod-pack overrides intact
  const clearedLocal = catalog.resetToDefaults({ authority: 'local' });
  assert.equal(clearedLocal, 2);
  assert.equal(
    catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A }).entries.find((e) => e.id === 'plugin.combo-banners')!
      .source,
    'default',
  );
  assert.equal(
    catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A }).entries.find((e) => e.id === 'mod.turbo-lap')!.source,
    'user',
  );

  // Full reset restores everything to smart defaults
  assert.equal(catalog.resetToDefaults(), 3);
  const resetView = catalog.forGame({ game: 'synth-racer', romHash: SYNTH_ROM_A });
  assert.equal(resetView.activeCount, 3);
  assert.equal(resetView.defaultCount, 3);
  assert.equal(resetView.syncModCount, 1);
  assert.equal(resetView.entries.every((e) => e.source === 'default'), true);
});

test('exportRoomSelection / applyRoomSelection sync host mods, ignore tampering, and preserve guest local prefs', async () => {
  const host = createExtensionCatalog(makeFixtureEntries());
  const guest = createExtensionCatalog(makeFixtureEntries());

  // Guest customizes local presentation plugins
  assert.deepEqual(guest.setEnabled('plugin.combo-banners', false, { role: 'guest', matchRunning: false }), {
    ok: true,
    changed: true,
  });
  assert.deepEqual(guest.setEnabled('result.podium-summary', false, { role: 'guest', matchRunning: false }), {
    ok: true,
    changed: true,
  });

  // Host enables turbo-lap and host-spotlight in lobby
  assert.deepEqual(host.setEnabled('mod.turbo-lap', true, { role: 'host', matchRunning: false }), {
    ok: true,
    changed: true,
  });
  assert.deepEqual(host.setEnabled('plugin.host-spotlight', true, { role: 'host', matchRunning: false }), {
    ok: true,
    changed: true,
  });

  // Before sync, host and guest have different startup digests
  const ctx = { game: 'synth-racer', romHash: SYNTH_ROM_A };
  const hostDigestBefore = await startingDigest(SYNTH_MEMORY_DIGEST, 2, host.activeCheatIds(ctx));
  const guestDigestBefore = await startingDigest(SYNTH_MEMORY_DIGEST, 2, guest.activeCheatIds(ctx));
  assert.notEqual(hostDigestBefore, guestDigestBefore);

  // Export over JSON wire
  const exported = host.exportRoomSelection();
  const wirePayload = JSON.parse(JSON.stringify(exported)) as {
    version: number;
    selections: Record<string, unknown>;
  };
  // Local-only plugins must NOT be exported in room selection
  assert.equal('plugin.combo-banners' in wirePayload.selections, false);
  assert.equal('result.podium-summary' in wirePayload.selections, false);
  assert.equal(wirePayload.selections['mod.turbo-lap'], true);
  assert.equal(wirePayload.selections['plugin.host-spotlight'], true);

  // Inject tampered keys (unknown ID, local-only plugin override, wrong type)
  wirePayload.selections['evil.unknown-mod'] = true;
  wirePayload.selections['plugin.combo-banners'] = true;
  wirePayload.selections['mod.unlock-tracks'] = 'yes-please';

  const result = guest.applyRoomSelection(wirePayload);
  assert.equal(result.ok, true);
  assert.equal(result.applied.includes('mod.turbo-lap'), true);
  assert.equal(result.applied.includes('plugin.host-spotlight'), true);
  assert.deepEqual(result.ignored, ['evil.unknown-mod', 'mod.unlock-tracks', 'plugin.combo-banners']);

  // Guest local-only preferences were preserved despite tampering!
  const guestView = guest.forGame(ctx);
  assert.equal(guestView.entries.find((e) => e.id === 'plugin.combo-banners')!.enabled, false);
  assert.equal(guestView.entries.find((e) => e.id === 'plugin.combo-banners')!.source, 'user');
  assert.equal(guestView.entries.find((e) => e.id === 'result.podium-summary')!.enabled, false);

  // Host-controlled entries synced cleanly and startup digests now match!
  assert.equal(guestView.entries.find((e) => e.id === 'mod.turbo-lap')!.enabled, true);
  assert.equal(guestView.entries.find((e) => e.id === 'plugin.host-spotlight')!.enabled, true);
  assert.deepEqual(host.activeCheatIds(ctx), guest.activeCheatIds(ctx));
  assert.deepEqual(host.activeRamPatches(ctx), guest.activeRamPatches(ctx));

  const guestDigestAfter = await startingDigest(SYNTH_MEMORY_DIGEST, 2, guest.activeCheatIds(ctx));
  assert.equal(hostDigestBefore, guestDigestAfter);

  // Malformed snapshots and prototype-pollution keys fail safely without throwing or mutating state
  assert.deepEqual(guest.applyRoomSelection(null), { ok: false, applied: [], ignored: [] });
  assert.deepEqual(guest.applyRoomSelection({ version: 2, selections: {} }), { ok: false, applied: [], ignored: [] });
  assert.deepEqual(guest.applyRoomSelection({ version: 1, selections: [] }), { ok: false, applied: [], ignored: [] });
  const protoTamper = JSON.parse('{"version":1,"selections":{"__proto__":true,"constructor":true}}');
  assert.deepEqual(guest.applyRoomSelection(protoTamper), {
    ok: true,
    applied: [],
    ignored: ['__proto__', 'constructor'],
  });

  // Scoped resetToDefaults by game context only clears overrides matching that game
  assert.deepEqual(guest.setEnabled('booth.finish-snap', false, { role: 'guest', matchRunning: false }), {
    ok: true,
    changed: true,
  });
  const clearedArena = guest.resetToDefaults({ kind: 'games', games: ['synth-arena'] });
  assert.equal(clearedArena, 3); // booth.finish-snap + all-games plugin.combo-banners + result.podium-summary
  // Restore guest local preference before testing host reset sync
  assert.deepEqual(guest.setEnabled('plugin.combo-banners', false, { role: 'guest', matchRunning: false }), {
    ok: true,
    changed: true,
  });

  // Host resets to defaults and re-syncs -> guest host-authority entries return to default source while local prefs stay
  host.resetToDefaults();
  const cleanResetSync = guest.applyRoomSelection(JSON.parse(JSON.stringify(host.exportRoomSelection())));
  assert.equal(cleanResetSync.ok, true);
  const afterResetView = guest.forGame(ctx);
  assert.equal(afterResetView.entries.find((e) => e.id === 'mod.turbo-lap')!.enabled, false);
  assert.equal(afterResetView.entries.find((e) => e.id === 'mod.turbo-lap')!.source, 'default');
  assert.equal(afterResetView.entries.find((e) => e.id === 'plugin.combo-banners')!.enabled, false);
  assert.equal(afterResetView.entries.find((e) => e.id === 'plugin.combo-banners')!.source, 'user');
});

test('applyRoomSelection checks Object.hasOwn immediately before reading each selection key', () => {
  const guest = createExtensionCatalog(makeFixtureEntries());
  const ctx = { game: 'synth-racer', romHash: SYNTH_ROM_A, role: 'guest' as const, matchRunning: false };
  // Pollute Object.prototype for 'mod.turbo-lap' so if a getter deletes it from selections,
  // reading rawSelections['mod.turbo-lap'] without Object.hasOwn would read inherited `true`!
  Object.defineProperty(Object.prototype, 'mod.turbo-lap', { value: true, configurable: true });
  try {
    const selections: Record<string, unknown> = { 'mod.turbo-lap': false };
    Object.defineProperty(selections, 'mod.aaa-delete-sibling', {
      enumerable: true,
      configurable: true,
      get() {
        delete selections['mod.turbo-lap'];
        return false;
      },
    });
    const res = guest.applyRoomSelection({ version: 1, selections });
    assert.equal(res.ok, true);
    assert.deepEqual(res.applied, []);
    assert.deepEqual(res.ignored, ['mod.aaa-delete-sibling', 'mod.turbo-lap']);
    assert.equal(guest.forGame(ctx).entries.find((e) => e.id === 'mod.turbo-lap')!.enabled, false);
  } finally {
    delete (Object.prototype as Record<string, unknown>)['mod.turbo-lap'];
  }
});
