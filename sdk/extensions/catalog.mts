// Unified Extension Catalog for Long Couch SDK.
// Combines all extension types (moment-plugin, mod-pack, result-plugin, bot,
// bot-modifier, booth-mode) behind a single lobby/room-facing registry with
// smart defaults, host vs. local authority policy, match-lock enforcement, and
// JSON-serializable room selection sync.
// @ref LLP 0001#d7
// @ref LLP 0001#d8
import {
  genreForGame,
  matchesExtensionScope,
  validateExtensionMeta,
  type ExtensionMeta,
  type ExtensionScope,
  type ExtensionType,
} from './manifest.mts';
import {
  matchesModPack,
  validateModPack,
  type ModPack,
  type ModPackApplyMode,
  type ModPackCategory,
  type ModPackMatchContext,
  type RamPatch,
} from './mod-packs.mts';

export type ExtensionAuthority = 'host' | 'local';
export type CatalogRole = 'host' | 'guest';
export type SelectionSource = 'default' | 'user';

export interface CatalogEntryInput {
  readonly meta: ExtensionMeta;
  readonly modPack?: ModPack;
  readonly authority?: ExtensionAuthority;
  readonly affectsSync?: boolean;
  readonly lockDuringMatch?: boolean;
}

export interface CatalogEntry {
  readonly meta: ExtensionMeta;
  readonly modPack?: ModPack;
  readonly affectsSync: boolean;
  readonly authority: ExtensionAuthority;
  readonly lockDuringMatch: boolean;
}

export interface CatalogGameQuery extends ModPackMatchContext {
  readonly game?: string | null;
  readonly romHash?: string | null;
  readonly matchRunning?: boolean;
  readonly role?: CatalogRole;
}

export interface CatalogEntryState {
  readonly id: string;
  readonly meta: ExtensionMeta;
  readonly modPack?: ModPack;
  readonly enabled: boolean;
  readonly source: SelectionSource;
  readonly locked: boolean;
  readonly lockDuringMatch: boolean;
  readonly affectsSync: boolean;
  readonly authority: ExtensionAuthority;
  readonly category?: ModPackCategory;
}

export interface CatalogGameView {
  readonly entries: readonly CatalogEntryState[];
  /** Number of applicable entries currently enabled. */
  readonly activeCount: number;
  /** Number of applicable entries currently active via smart defaults (`enabled && source === 'default'`). */
  readonly defaultCount: number;
  /** Number of applicable entries currently enabled that affect sync (`mod-pack`). */
  readonly syncModCount: number;
}

export interface SetEnabledContext {
  readonly role: CatalogRole;
  readonly matchRunning: boolean;
}

export type SetEnabledFailureReason = 'unknown' | 'host-only' | 'locked-during-match';

export type SetEnabledResult =
  | Readonly<{ ok: true; changed: boolean }>
  | Readonly<{ ok: false; reason: SetEnabledFailureReason }>;

export type CatalogResetScope =
  | ExtensionScope
  | ModPackMatchContext
  | Readonly<{ authority: ExtensionAuthority }>
  | string;

export interface RoomSelectionSnapshot {
  readonly version: 1;
  readonly selections: Readonly<Record<string, boolean>>;
}

export interface ApplyRoomSelectionOptions {
  readonly matchRunning?: boolean;
}

export interface ApplyRoomSelectionResult {
  readonly ok: boolean;
  readonly applied: readonly string[];
  readonly ignored: readonly string[];
}

export interface ExtensionCatalog {
  list(): readonly CatalogEntry[];
  get(id: string): CatalogEntry | null;
  forGame(ctx?: CatalogGameQuery): CatalogGameView;
  setEnabled(id: string, enabled: boolean, ctx: SetEnabledContext): SetEnabledResult;
  resetToDefaults(scope?: CatalogResetScope): number;
  activeModPacks(ctx?: ModPackMatchContext): readonly ModPack[];
  activeCheatIds(ctx?: ModPackMatchContext): readonly string[];
  activeRamPatches(ctx?: ModPackMatchContext, mode?: ModPackApplyMode): readonly RamPatch[];
  exportRoomSelection(): RoomSelectionSnapshot;
  applyRoomSelection(snapshot: unknown, options?: ApplyRoomSelectionOptions): ApplyRoomSelectionResult;
}

const HOST_REQUIRED_TYPES = new Set<ExtensionType>(['mod-pack', 'bot', 'bot-modifier']);
const RES_UNKNOWN: SetEnabledResult = Object.freeze({ ok: false as const, reason: 'unknown' as const });
const RES_HOST_ONLY: SetEnabledResult = Object.freeze({ ok: false as const, reason: 'host-only' as const });
const RES_LOCKED: SetEnabledResult = Object.freeze({ ok: false as const, reason: 'locked-during-match' as const });
const RES_OK_CHANGED: SetEnabledResult = Object.freeze({ ok: true as const, changed: true });
const RES_OK_UNCHANGED: SetEnabledResult = Object.freeze({ ok: true as const, changed: false });
const EMPTY_STRINGS: readonly string[] = Object.freeze([]);
const EMPTY_PACKS: readonly ModPack[] = Object.freeze([]);
const EMPTY_PATCHES: readonly RamPatch[] = Object.freeze([]);
const INVALID_APPLY_RESULT: ApplyRoomSelectionResult = Object.freeze({
  ok: false,
  applied: EMPTY_STRINGS,
  ignored: EMPTY_STRINGS,
});

function normalizeRomHash(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : '';
}

function validatedPackMatches(
  pack: ModPack,
  game: string | null | undefined,
  normalizedRomHash: string,
): boolean {
  if (!matchesExtensionScope(pack.meta.scope, game)) return false;
  const hashes = pack.romHashes;
  if (hashes !== undefined && hashes.length > 0) {
    if (!normalizedRomHash) return false;
    for (let i = 0; i < hashes.length; i++) {
      if (hashes[i] === normalizedRomHash) return true;
    }
    return false;
  }
  return true;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function freezeExtensionMeta(meta: ExtensionMeta): ExtensionMeta {
  if (!isPlainRecord(meta)) {
    throw new TypeError('ExtensionMeta must be an object');
  }
  const rawId = meta.id;
  const rawName = meta.name;
  const rawSummary = meta.summary;
  const rawType = meta.type;
  const rawScope = meta.scope;
  const rawDefaultEnabled: unknown = meta.defaultEnabled;
  const rawAuthor: unknown = meta.author;
  const rawVersion: unknown = meta.version;
  const rawTags: unknown = meta.tags;

  let clonedScope: ExtensionMeta['scope'];
  if (isPlainRecord(rawScope)) {
    const rawKind = rawScope.kind;
    if (rawKind === 'all') {
      clonedScope = Object.freeze({ kind: 'all' as const });
    } else if (rawKind === 'genre' && Array.isArray(rawScope.genres)) {
      clonedScope = Object.freeze({ kind: 'genre' as const, genres: Object.freeze([...rawScope.genres]) });
    } else if (rawKind === 'games' && Array.isArray(rawScope.games)) {
      clonedScope = Object.freeze({ kind: 'games' as const, games: Object.freeze([...rawScope.games]) });
    } else {
      clonedScope = rawScope as unknown as ExtensionMeta['scope'];
    }
  } else {
    clonedScope = rawScope as ExtensionMeta['scope'];
  }

  const snapshot: {
    id: string;
    name: string;
    summary: string;
    type: ExtensionMeta['type'];
    scope: ExtensionMeta['scope'];
    defaultEnabled?: boolean;
    author?: string;
    version?: string;
    tags?: readonly string[];
  } = {
    id: rawId,
    name: rawName,
    summary: rawSummary,
    type: rawType,
    scope: clonedScope,
  };

  validateExtensionMeta(snapshot);

  if (rawDefaultEnabled !== undefined && typeof rawDefaultEnabled !== 'boolean') {
    throw new TypeError(`Extension "${snapshot.id}" defaultEnabled must be a boolean`);
  }
  if (rawAuthor !== undefined && typeof rawAuthor !== 'string') {
    throw new TypeError(`Extension "${snapshot.id}" author must be a string`);
  }
  if (rawVersion !== undefined && typeof rawVersion !== 'string') {
    throw new TypeError(`Extension "${snapshot.id}" version must be a string`);
  }
  if (rawTags !== undefined) {
    if (!Array.isArray(rawTags) || rawTags.some((t) => typeof t !== 'string' || !t.trim())) {
      throw new TypeError(`Extension "${snapshot.id}" tags must be an array of non-empty strings`);
    }
    snapshot.tags = Object.freeze([...rawTags]);
  }
  if (rawDefaultEnabled !== undefined) snapshot.defaultEnabled = rawDefaultEnabled;
  if (rawAuthor !== undefined) snapshot.author = rawAuthor;
  if (rawVersion !== undefined) snapshot.version = rawVersion;

  return Object.freeze(snapshot);
}

function normalizeCatalogEntry(input: CatalogEntryInput): CatalogEntry {
  if (!isPlainRecord(input)) {
    throw new TypeError('CatalogEntry must be an object');
  }

  const rawMeta = input.meta as ExtensionMeta;
  const rawModPack: unknown = input.modPack;
  const rawAuthority: unknown = input.authority;
  const rawAffectsSync: unknown = input.affectsSync;
  const rawLockDuringMatch: unknown = input.lockDuringMatch;

  const meta = freezeExtensionMeta(rawMeta);

  if (rawAuthority !== undefined && rawAuthority !== 'host' && rawAuthority !== 'local') {
    throw new TypeError(`Catalog entry "${meta.id}" has invalid authority "${String(rawAuthority)}"`);
  }
  if (rawAffectsSync !== undefined && typeof rawAffectsSync !== 'boolean') {
    throw new TypeError(`Catalog entry "${meta.id}" affectsSync must be a boolean`);
  }
  if (rawLockDuringMatch !== undefined && typeof rawLockDuringMatch !== 'boolean') {
    throw new TypeError(`Catalog entry "${meta.id}" lockDuringMatch must be a boolean`);
  }

  if (meta.type === 'mod-pack') {
    if (rawModPack === undefined) {
      throw new TypeError(`Catalog entry "${meta.id}" with type "mod-pack" requires a modPack`);
    }
    const validatedPack = validateModPack(rawModPack as ModPack);
    if (validatedPack.meta.id !== meta.id) {
      throw new TypeError(
        `Catalog entry "${meta.id}" modPack.meta.id mismatch ("${validatedPack.meta.id}")`,
      );
    }
    if (rawAffectsSync === false) {
      throw new TypeError(`Catalog entry "${meta.id}" is a mod-pack and must have affectsSync: true`);
    }
    if (rawAuthority === 'local') {
      throw new TypeError(`Catalog entry "${meta.id}" is a mod-pack and must have authority: "host"`);
    }
    if (rawLockDuringMatch === false) {
      throw new TypeError(`Catalog entry "${meta.id}" is a mod-pack and must have lockDuringMatch: true`);
    }

    return Object.freeze({
      meta: validatedPack.meta,
      modPack: validatedPack,
      affectsSync: true,
      authority: 'host' as const,
      lockDuringMatch: true,
    });
  }

  if (rawModPack !== undefined) {
    throw new TypeError(`Catalog entry "${meta.id}" with type "${meta.type}" cannot carry a modPack`);
  }
  // @ref LLP 0001#d7 — presentation plugins and non-mod extensions never alter game sync state
  if (rawAffectsSync === true) {
    throw new TypeError(`Catalog entry "${meta.id}" with type "${meta.type}" cannot set affectsSync: true`);
  }

  let authority: ExtensionAuthority;
  if (HOST_REQUIRED_TYPES.has(meta.type)) {
    if (rawAuthority === 'local') {
      throw new TypeError(`Catalog entry "${meta.id}" with type "${meta.type}" must have authority: "host"`);
    }
    authority = 'host';
  } else {
    authority = rawAuthority ?? 'local';
  }

  const lockDuringMatch = rawLockDuringMatch ?? false;

  return Object.freeze({
    meta,
    affectsSync: false,
    authority,
    lockDuringMatch,
  });
}

function entryMatchesGame(entry: CatalogEntry, ctx: ModPackMatchContext): boolean {
  if (entry.modPack) {
    return matchesModPack(entry.modPack, ctx);
  }
  return matchesExtensionScope(entry.meta.scope, ctx?.game);
}

function entryMatchesResetScope(entry: CatalogEntry, scope: CatalogResetScope): boolean {
  if (typeof scope === 'string') {
    return matchesExtensionScope(entry.meta.scope, scope);
  }
  if (!isPlainRecord(scope)) return false;

  if ('authority' in scope && (scope.authority === 'host' || scope.authority === 'local')) {
    return entry.authority === scope.authority;
  }

  if ('kind' in scope) {
    const extScope = scope as ExtensionScope;
    if (extScope.kind === 'all') return true;
    if (extScope.kind === 'games') {
      return extScope.games.some((g) => matchesExtensionScope(entry.meta.scope, g));
    }
    if (extScope.kind === 'genre') {
      const entryScope = entry.meta.scope;
      if (entryScope.kind === 'all') return true;
      if (entryScope.kind === 'genre') {
        return entryScope.genres.some((g) => extScope.genres.includes(g));
      }
      return entryScope.games.some((gameId) => {
        const genre = genreForGame(gameId);
        return genre !== null && extScope.genres.includes(genre);
      });
    }
    return false;
  }

  return entryMatchesGame(entry, scope as ModPackMatchContext);
}

/**
 * Convenience helper to build a `CatalogEntryInput` directly from a `ModPack`.
 */
export function catalogEntryFromModPack(pack: ModPack): CatalogEntry {
  return normalizeCatalogEntry({ meta: pack.meta, modPack: pack });
}

/**
 * Creates a unified extension catalog combining all Long Couch extension types
 * behind one lobby/room-facing registry.
 */
// @ref LLP 0001#d8 — host owns the catalog, smart defaults, and policy enforcement
export function createExtensionCatalog(entries: readonly CatalogEntryInput[]): ExtensionCatalog {
  if (!Array.isArray(entries)) {
    throw new TypeError('createExtensionCatalog requires an array of entries');
  }

  const entriesById = new Map<string, CatalogEntry>();
  for (let i = 0; i < entries.length; i++) {
    const normalized = normalizeCatalogEntry(entries[i]!);
    entriesById.set(normalized.meta.id, normalized);
  }

  const sortedEntries: readonly CatalogEntry[] = Object.freeze(
    Array.from(entriesById.values()).sort((a, b) => compareStrings(a.meta.id, b.meta.id)),
  );

  const allModPacks: readonly ModPack[] = Object.freeze(
    sortedEntries.flatMap((entry) => (entry.modPack ? [entry.modPack] : [])),
  );

  const userOverrides = new Map<string, boolean>();

  function isEnabled(entry: CatalogEntry): boolean {
    const override = userOverrides.get(entry.meta.id);
    return override !== undefined ? override : entry.meta.defaultEnabled === true;
  }

  function forGame(ctx: CatalogGameQuery = {}): CatalogGameView {
    const matchRunning = Boolean(ctx?.matchRunning);
    const role: CatalogRole = ctx?.role === 'guest' ? 'guest' : 'host';
    const game = ctx?.game;
    const normalizedRomHash = normalizeRomHash(ctx?.romHash);

    const list: CatalogEntryState[] = [];
    let activeCount = 0;
    let defaultCount = 0;
    let syncModCount = 0;

    for (let i = 0; i < sortedEntries.length; i++) {
      const entry = sortedEntries[i]!;
      const modPack = entry.modPack;
      if (modPack !== undefined) {
        if (!validatedPackMatches(modPack, game, normalizedRomHash)) continue;
      } else if (!matchesExtensionScope(entry.meta.scope, game)) {
        continue;
      }

      const id = entry.meta.id;
      const override = userOverrides.get(id);
      const hasOverride = override !== undefined;
      const enabled = hasOverride ? override : entry.meta.defaultEnabled === true;
      const source: SelectionSource = hasOverride ? 'user' : 'default';
      const locked = (matchRunning && entry.lockDuringMatch) || (role === 'guest' && entry.authority === 'host');

      if (enabled) {
        activeCount++;
        if (!hasOverride) defaultCount++;
        if (entry.affectsSync) syncModCount++;
      }

      if (modPack !== undefined) {
        list.push(
          Object.freeze({
            id,
            meta: entry.meta,
            modPack,
            enabled,
            source,
            locked,
            lockDuringMatch: entry.lockDuringMatch,
            affectsSync: entry.affectsSync,
            authority: entry.authority,
            category: modPack.category,
          }),
        );
      } else {
        list.push(
          Object.freeze({
            id,
            meta: entry.meta,
            enabled,
            source,
            locked,
            lockDuringMatch: entry.lockDuringMatch,
            affectsSync: entry.affectsSync,
            authority: entry.authority,
          }),
        );
      }
    }

    return Object.freeze({
      entries: Object.freeze(list),
      activeCount,
      defaultCount,
      syncModCount,
    });
  }

  function setEnabled(id: string, enabled: boolean, ctx: SetEnabledContext): SetEnabledResult {
    if (typeof id !== 'string') return RES_UNKNOWN;
    const entry = entriesById.get(id);
    if (!entry) return RES_UNKNOWN;

    const role = ctx?.role;
    const matchRunning = Boolean(ctx?.matchRunning);

    if (entry.authority === 'host' && role !== 'host') return RES_HOST_ONLY;
    if (entry.lockDuringMatch && matchRunning) return RES_LOCKED;

    const prev = isEnabled(entry);
    const next = Boolean(enabled);
    if (prev === next) return RES_OK_UNCHANGED;

    userOverrides.set(id, next);
    return RES_OK_CHANGED;
  }

  function resetToDefaults(scope?: CatalogResetScope): number {
    if (scope === undefined || scope === null) {
      const cleared = userOverrides.size;
      userOverrides.clear();
      return cleared;
    }

    let cleared = 0;
    for (const id of userOverrides.keys()) {
      const entry = entriesById.get(id);
      if (entry && entryMatchesResetScope(entry, scope)) {
        userOverrides.delete(id);
        cleared++;
      }
    }
    return cleared;
  }

  function activeModPacks(ctx: ModPackMatchContext = {}): readonly ModPack[] {
    if (allModPacks.length === 0) return EMPTY_PACKS;
    const game = ctx?.game;
    const normalizedRomHash = normalizeRomHash(ctx?.romHash);
    const active: ModPack[] = [];
    for (let i = 0; i < allModPacks.length; i++) {
      const pack = allModPacks[i]!;
      if (!validatedPackMatches(pack, game, normalizedRomHash)) continue;
      const override = userOverrides.get(pack.meta.id);
      const enabled = override !== undefined ? override : pack.meta.defaultEnabled === true;
      if (enabled) active.push(pack);
    }
    return active.length === 0 ? EMPTY_PACKS : Object.freeze(active);
  }

  function activeCheatIds(ctx: ModPackMatchContext = {}): readonly string[] {
    if (allModPacks.length === 0) return EMPTY_STRINGS;
    const game = ctx?.game;
    const normalizedRomHash = normalizeRomHash(ctx?.romHash);
    const ids: string[] = [];
    for (let i = 0; i < allModPacks.length; i++) {
      const pack = allModPacks[i]!;
      if (!validatedPackMatches(pack, game, normalizedRomHash)) continue;
      const id = pack.meta.id;
      const override = userOverrides.get(id);
      const enabled = override !== undefined ? override : pack.meta.defaultEnabled === true;
      if (enabled) ids.push(id);
    }
    return ids.length === 0 ? EMPTY_STRINGS : Object.freeze(ids);
  }

  function activeRamPatches(ctx: ModPackMatchContext = {}, mode?: ModPackApplyMode): readonly RamPatch[] {
    if (mode !== undefined && mode !== 'boot' && mode !== 'every-frame') {
      throw new TypeError(`Invalid ModPackApplyMode "${String(mode)}"`);
    }
    if (allModPacks.length === 0) return EMPTY_PATCHES;
    const game = ctx?.game;
    const normalizedRomHash = normalizeRomHash(ctx?.romHash);
    let merged: Map<number, RamPatch> | null = null;
    for (let i = 0; i < allModPacks.length; i++) {
      const pack = allModPacks[i]!;
      if (mode !== undefined && pack.applyAt !== mode) continue;
      if (!validatedPackMatches(pack, game, normalizedRomHash)) continue;
      const override = userOverrides.get(pack.meta.id);
      const enabled = override !== undefined ? override : pack.meta.defaultEnabled === true;
      if (!enabled) continue;
      const patches = pack.patches;
      if (merged === null) merged = new Map<number, RamPatch>();
      for (let j = 0; j < patches.length; j++) {
        const clean = patches[j]!;
        const key = (clean.address << 2) | clean.width;
        if (merged.has(key)) merged.delete(key);
        merged.set(key, clean);
      }
    }
    return merged === null || merged.size === 0 ? EMPTY_PATCHES : Object.freeze(Array.from(merged.values()));
  }

  function exportRoomSelection(): RoomSelectionSnapshot {
    const selections: Record<string, boolean> = {};
    for (let i = 0; i < sortedEntries.length; i++) {
      const entry = sortedEntries[i]!;
      if (entry.authority !== 'host') continue;
      selections[entry.meta.id] = isEnabled(entry);
    }
    return Object.freeze({
      version: 1 as const,
      selections: Object.freeze(selections),
    });
  }

  function applyRoomSelection(
    snapshot: unknown,
    options?: ApplyRoomSelectionOptions,
  ): ApplyRoomSelectionResult {
    if (!isPlainRecord(snapshot)) return INVALID_APPLY_RESULT;
    const rawVersion: unknown = snapshot.version;
    const rawSelections: unknown = snapshot.selections;
    if (rawVersion !== 1 || !isPlainRecord(rawSelections)) return INVALID_APPLY_RESULT;

    const matchRunning = Boolean(options?.matchRunning);
    const keys = Object.keys(rawSelections);
    if (keys.length > 1) keys.sort(compareStrings);
    const applied: string[] = [];
    const ignored: string[] = [];

    for (let i = 0; i < keys.length; i++) {
      const id = keys[i]!;
      if (!Object.hasOwn(rawSelections, id)) {
        ignored.push(id);
        continue;
      }
      const val: unknown = rawSelections[id];
      const entry = entriesById.get(id);
      if (
        !entry ||
        entry.authority !== 'host' ||
        typeof val !== 'boolean' ||
        (matchRunning && entry.lockDuringMatch)
      ) {
        ignored.push(id);
        continue;
      }

      const defaultVal = entry.meta.defaultEnabled === true;
      if (val === defaultVal) {
        userOverrides.delete(id);
      } else {
        userOverrides.set(id, val);
      }
      applied.push(id);
    }

    return Object.freeze({
      ok: true,
      applied: applied.length === 0 ? EMPTY_STRINGS : Object.freeze(applied),
      ignored: ignored.length === 0 ? EMPTY_STRINGS : Object.freeze(ignored),
    });
  }

  return Object.freeze({
    list: () => sortedEntries,
    get: (id: string) => (typeof id === 'string' ? (entriesById.get(id) ?? null) : null),
    forGame,
    setEnabled,
    resetToDefaults,
    activeModPacks,
    activeCheatIds,
    activeRamPatches,
    exportRoomSelection,
    applyRoomSelection,
  });
}
