// Declarative RAM-Patch Mod Packs for Long Couch SDK.
// Data-only extension contract for unlocks, timing fixes, and house-rule mutators
// so they live in the same extension ecosystem without allowing arbitrary JS to
// mutate RDRAM mid-frame.
// @ref LLP 0001#d7
// @ref LLP 0001#d8
import { matchesExtensionScope, validateExtensionMeta, type ExtensionMeta } from './manifest.mts';

/** Size of N64 8 MiB Expansion Pak RDRAM in bytes. */
export const RDRAM_SIZE = 0x800000;

/** N64 KSEG0 cached virtual base address for RDRAM. */
export const KSEG0_BASE = 0x80000000;

export type RamPatchWidth = 1 | 2;

/**
 * Single byte or 16-bit big-endian write into N64 RDRAM.
 * Matches `@longcouch/n64` `applyRamPatches` directly.
 */
export type RamPatch = Readonly<{
  address: number;
  width: RamPatchWidth;
  value: number;
}>;

export type ModPackCategory = 'unlock' | 'fix' | 'mutator';

export type ModPackApplyMode = 'boot' | 'every-frame';

export interface ModPack {
  readonly meta: ExtensionMeta;
  readonly category: ModPackCategory;
  readonly applyAt: ModPackApplyMode;
  readonly romHashes?: readonly string[];
  readonly patches: readonly RamPatch[];
}

export interface ModPackMatchContext {
  readonly game?: string | null;
  readonly romHash?: string | null;
}

export type ModPackSelection = Readonly<Record<string, boolean>> | ReadonlyMap<string, boolean>;

const VALID_CATEGORIES = new Set<ModPackCategory>(['unlock', 'fix', 'mutator']);
const VALID_APPLY_MODES = new Set<ModPackApplyMode>(['boot', 'every-frame']);
const EMPTY_PACKS: readonly ModPack[] = Object.freeze([]);
const EMPTY_PATCHES: readonly RamPatch[] = Object.freeze([]);
const EMPTY_STRINGS: readonly string[] = Object.freeze([]);

// Tracks deeply-frozen ModPacks produced by validateModPack() so collectRamPatches()
// and matchesModPack() can skip redundant patch re-validation and lowercasing.
const VALIDATED_MOD_PACKS = new WeakSet<ModPack>();

function isLowercaseHex(s: string): boolean {
  const len = s.length;
  if (len < 8 || len > 128) return false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validates and normalizes a single N64 RDRAM patch.
 * Accepts either 24-bit RDRAM offsets (`0..0x7FFFFF`) or KSEG0 virtual addresses
 * (`0x80000000..0x807FFFFF`) and normalizes to a 24-bit RDRAM offset.
 */
export function validateRamPatch(patch: RamPatch, label = 'patch'): RamPatch {
  if (!isPlainRecord(patch)) {
    throw new TypeError(`Invalid ${label}: must be an object`);
  }
  const rawAddress: unknown = patch.address;
  const rawWidth: unknown = patch.width;
  const rawValue: unknown = patch.value;

  if (typeof rawAddress !== 'number' || !Number.isInteger(rawAddress)) {
    throw new TypeError(`Invalid ${label}: address must be an integer`);
  }

  let offset: number;
  if (rawAddress >= 0 && rawAddress < RDRAM_SIZE) {
    offset = rawAddress;
  } else if (rawAddress >= KSEG0_BASE && rawAddress < KSEG0_BASE + RDRAM_SIZE) {
    offset = rawAddress - KSEG0_BASE;
  } else {
    throw new RangeError(
      `Invalid ${label}: address 0x${rawAddress.toString(16)} is outside 8 MiB RDRAM (0..0x7FFFFF or 0x80000000..0x807FFFFF)`,
    );
  }

  if (rawWidth !== 1 && rawWidth !== 2) {
    throw new TypeError(`Invalid ${label}: width must be 1 or 2`);
  }

  if (rawWidth === 2) {
    if ((offset & 1) !== 0) {
      throw new RangeError(`Invalid ${label}: width-2 address 0x${offset.toString(16)} must be 2-byte aligned`);
    }
    if (offset + 2 > RDRAM_SIZE) {
      throw new RangeError(`Invalid ${label}: width-2 address 0x${offset.toString(16)} exceeds 8 MiB RDRAM`);
    }
  }

  if (typeof rawValue !== 'number' || !Number.isInteger(rawValue)) {
    throw new TypeError(`Invalid ${label}: value must be an integer`);
  }
  const maxValue = rawWidth === 1 ? 0xff : 0xffff;
  if (rawValue < 0 || rawValue > maxValue) {
    throw new RangeError(
      `Invalid ${label}: value ${rawValue} out of range for width ${rawWidth} (0..0x${maxValue.toString(16)})`,
    );
  }

  return Object.freeze({
    address: offset,
    width: rawWidth,
    value: rawValue,
  });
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

/**
 * Validates and deep-freezes a declarative `ModPack`.
 * Rejects invalid metadata, wrong extension type, invalid categories/modes,
 * malformed ROM hashes, and empty/unaligned/out-of-range RAM patches.
 */
export function validateModPack(pack: ModPack): ModPack {
  if (!isPlainRecord(pack)) {
    throw new TypeError('ModPack must be an object');
  }

  const rawMeta = pack.meta as ExtensionMeta;
  const rawCategory: unknown = pack.category;
  const rawApplyAt: unknown = pack.applyAt;
  const rawRomHashes: unknown = pack.romHashes;
  const rawPatches: unknown = pack.patches;

  const meta = freezeExtensionMeta(rawMeta);
  if (meta.type !== 'mod-pack') {
    throw new TypeError(`ModPack "${meta.id}" must have meta.type === "mod-pack" (got "${meta.type}")`);
  }

  if (typeof rawCategory !== 'string' || !VALID_CATEGORIES.has(rawCategory as ModPackCategory)) {
    throw new TypeError(`ModPack "${meta.id}" has invalid category "${String(rawCategory)}"`);
  }

  if (typeof rawApplyAt !== 'string' || !VALID_APPLY_MODES.has(rawApplyAt as ModPackApplyMode)) {
    throw new TypeError(`ModPack "${meta.id}" has invalid applyAt mode "${String(rawApplyAt)}"`);
  }

  let frozenRomHashes: readonly string[] | undefined;
  if (rawRomHashes !== undefined) {
    if (!Array.isArray(rawRomHashes) || rawRomHashes.length === 0) {
      throw new TypeError(`ModPack "${meta.id}" romHashes must be a non-empty array of lowercase hex strings`);
    }
    const seenHashes = new Set<string>();
    const hashes: string[] = [];
    for (let i = 0; i < rawRomHashes.length; i++) {
      const hash: unknown = rawRomHashes[i];
      if (typeof hash !== 'string' || !isLowercaseHex(hash)) {
        throw new TypeError(`ModPack "${meta.id}" has invalid lowercase hex romHash at index ${i}`);
      }
      if (!seenHashes.has(hash)) {
        seenHashes.add(hash);
        hashes.push(hash);
      }
    }
    frozenRomHashes = Object.freeze(hashes);
  }

  if (!Array.isArray(rawPatches) || rawPatches.length === 0) {
    throw new TypeError(`ModPack "${meta.id}" requires a non-empty patches array`);
  }

  const frozenPatches: RamPatch[] = new Array(rawPatches.length);
  for (let i = 0; i < rawPatches.length; i++) {
    frozenPatches[i] = validateRamPatch(rawPatches[i] as RamPatch, `ModPack "${meta.id}" patch[${i}]`);
  }

  const result: {
    meta: ExtensionMeta;
    category: ModPackCategory;
    applyAt: ModPackApplyMode;
    romHashes?: readonly string[];
    patches: readonly RamPatch[];
  } = {
    meta,
    category: rawCategory as ModPackCategory,
    applyAt: rawApplyAt as ModPackApplyMode,
    patches: Object.freeze(frozenPatches),
  };
  if (frozenRomHashes !== undefined) {
    result.romHashes = frozenRomHashes;
  }

  const frozen = Object.freeze(result);
  VALIDATED_MOD_PACKS.add(frozen);
  return frozen;
}

function normalizeRomHash(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.toLowerCase() : '';
}

function matchesModPackNormalized(
  pack: ModPack,
  game: string | null | undefined,
  normalizedRomHash: string,
): boolean {
  if (!pack || typeof pack !== 'object' || !pack.meta) return false;
  if (!matchesExtensionScope(pack.meta.scope, game)) return false;

  const hashes = pack.romHashes;
  if (hashes !== undefined && hashes.length > 0) {
    if (!normalizedRomHash) return false;
    const preLower = VALIDATED_MOD_PACKS.has(pack);
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i]!;
      if ((preLower ? h : h.toLowerCase()) === normalizedRomHash) {
        return true;
      }
    }
    return false;
  }

  return true;
}

/**
 * Checks whether a mod pack applies to the given game and optional ROM hash.
 * Enforces both `pack.meta.scope` and `pack.romHashes` (when pinned).
 */
export function matchesModPack(pack: ModPack, ctx: ModPackMatchContext = {}): boolean {
  return matchesModPackNormalized(pack, ctx?.game, normalizeRomHash(ctx?.romHash));
}

function readSelectionOverride(
  selection: ModPackSelection | null | undefined,
  id: string,
): boolean | undefined {
  if (!selection) return undefined;
  if (selection instanceof Map) {
    const val = selection.get(id);
    return typeof val === 'boolean' ? val : undefined;
  }
  if (typeof selection === 'object') {
    if (Object.prototype.hasOwnProperty.call(selection, id)) {
      const val = (selection as Record<string, unknown>)[id];
      return typeof val === 'boolean' ? val : undefined;
    }
  }
  return undefined;
}

function isStrictlySortedUniquePacks(packs: readonly ModPack[]): boolean {
  let prevId = '';
  for (let i = 0; i < packs.length; i++) {
    const pack = packs[i];
    if (!pack || !pack.meta || typeof pack.meta.id !== 'string') return false;
    const id = pack.meta.id;
    if (i > 0 && !(prevId < id)) return false;
    prevId = id;
  }
  return true;
}

/**
 * Resolves the deterministic, ID-sorted list of active `ModPack`s for a game/ROM.
 * Honors `meta.defaultEnabled` unless explicitly overridden in `selection`.
 */
export function resolveActiveModPacks(
  packs: readonly ModPack[],
  selection: ModPackSelection | null | undefined,
  ctx: ModPackMatchContext = {},
): readonly ModPack[] {
  if (!Array.isArray(packs) || packs.length === 0) return EMPTY_PACKS;

  const game = ctx?.game;
  const normalizedRomHash = normalizeRomHash(ctx?.romHash);

  if (isStrictlySortedUniquePacks(packs)) {
    const active: ModPack[] = [];
    for (let i = 0; i < packs.length; i++) {
      const pack = packs[i]!;
      if (!matchesModPackNormalized(pack, game, normalizedRomHash)) continue;
      const override = readSelectionOverride(selection, pack.meta.id);
      const enabled = override !== undefined ? override : pack.meta.defaultEnabled === true;
      if (enabled) active.push(pack);
    }
    return active.length === 0 ? EMPTY_PACKS : Object.freeze(active);
  }

  const uniqueById = new Map<string, ModPack>();
  for (let i = 0; i < packs.length; i++) {
    const pack = packs[i];
    if (!pack || !pack.meta || typeof pack.meta.id !== 'string') continue;
    uniqueById.set(pack.meta.id, pack);
  }

  const active: ModPack[] = [];
  for (const pack of uniqueById.values()) {
    if (!matchesModPackNormalized(pack, game, normalizedRomHash)) continue;
    const override = readSelectionOverride(selection, pack.meta.id);
    const enabled = override !== undefined ? override : pack.meta.defaultEnabled === true;
    if (enabled) active.push(pack);
  }

  if (active.length === 0) return EMPTY_PACKS;
  if (active.length > 1) active.sort((a, b) => compareStrings(a.meta.id, b.meta.id));
  return Object.freeze(active);
}

/**
 * Collects merged, normalized, frozen `RamPatch`es ready to pass to
 * `adapter.applyRamPatches(...)`.
 *
 * Conflict resolution is deterministic: packs are processed in sorted `meta.id`
 * order, and a later pack overrides an earlier pack on identical `(address, width)`.
 */
export function collectRamPatches(packs: readonly ModPack[], mode?: ModPackApplyMode): readonly RamPatch[] {
  if (mode !== undefined && !VALID_APPLY_MODES.has(mode)) {
    throw new TypeError(`Invalid ModPackApplyMode "${String(mode)}"`);
  }
  if (!Array.isArray(packs) || packs.length === 0) return EMPTY_PATCHES;

  let ordered: readonly ModPack[];
  if (isStrictlySortedUniquePacks(packs)) {
    ordered = packs;
  } else {
    const uniqueById = new Map<string, ModPack>();
    for (let i = 0; i < packs.length; i++) {
      const pack = packs[i];
      if (!pack || !pack.meta || typeof pack.meta.id !== 'string') continue;
      if (mode !== undefined && pack.applyAt !== mode) continue;
      uniqueById.set(pack.meta.id, pack);
    }
    if (uniqueById.size === 0) return EMPTY_PATCHES;
    ordered = Array.from(uniqueById.values()).sort((a, b) => compareStrings(a.meta.id, b.meta.id));
  }

  // Integer key `(address << 2) | width` fits cleanly in a 26-bit Smi (address < 0x800000).
  const merged = new Map<number, RamPatch>();

  for (let i = 0; i < ordered.length; i++) {
    const pack = ordered[i]!;
    if (mode !== undefined && pack.applyAt !== mode) continue;
    const preValidated = VALIDATED_MOD_PACKS.has(pack);
    const patches = pack.patches;
    for (let j = 0; j < patches.length; j++) {
      const clean = preValidated
        ? patches[j]!
        : validateRamPatch(patches[j]!, `ModPack "${pack.meta.id}" patch[${j}]`);
      const key = (clean.address << 2) | clean.width;
      // Delete before set so later-pack overrides sit in deterministic later-pack order.
      if (merged.has(key)) merged.delete(key);
      merged.set(key, clean);
    }
  }

  return merged.size === 0 ? EMPTY_PATCHES : Object.freeze(Array.from(merged.values()));
}

/**
 * Returns canonical sorted unique string IDs ready to pass directly to
 * `startingDigest(memory, inputDelay, cheatIds)` in `sdk/play/lobby.mjs`.
 */
export function activeCheatIds(packs: readonly ModPack[]): readonly string[] {
  if (!Array.isArray(packs) || packs.length === 0) return EMPTY_STRINGS;
  if (isStrictlySortedUniquePacks(packs)) {
    const out: string[] = [];
    for (let i = 0; i < packs.length; i++) {
      const id = packs[i]!.meta.id;
      if (id.length > 0) out.push(id);
    }
    return out.length === 0 ? EMPTY_STRINGS : Object.freeze(out);
  }
  const unique = new Set<string>();
  for (let i = 0; i < packs.length; i++) {
    const id = packs[i]?.meta?.id;
    if (typeof id === 'string' && id.length > 0) {
      unique.add(id);
    }
  }
  return unique.size === 0 ? EMPTY_STRINGS : Object.freeze([...unique].sort(compareStrings));
}
