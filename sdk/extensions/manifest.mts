// Standard metadata and scope organization spec for Long Couch SDK extensions.
// Shared across Live Moment Plugins, bots, Synced Mod Packs, and Result Plugins
// so the lobby and live UI can organize, filter, describe, and toggle every extension
// cleanly by game, genre, or all-games scope.

export type ExtensionType = 'moment-plugin' | 'bot' | 'bot-modifier' | 'mod-pack' | 'booth-mode' | 'result-plugin';

export type GameGenre = 'racing' | 'shooter' | 'fighter' | 'sports';

export type ExtensionScope =
  | Readonly<{ kind: 'all' }>
  | Readonly<{ kind: 'genre'; genres: readonly GameGenre[] }>
  | Readonly<{ kind: 'games'; games: readonly string[] }>;

export interface ExtensionMeta {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly type: ExtensionType;
  readonly scope: ExtensionScope;
  readonly defaultEnabled?: boolean;
  readonly author?: string;
  readonly version?: string;
  readonly tags?: readonly string[];
}

export const GAME_GENRE_MAP: Readonly<Record<string, GameGenre>> = Object.freeze({
  mk64: 'racing',
  dkr: 'racing',
  goldeneye: 'shooter',
  ssb64: 'fighter',
  'mario-tennis': 'sports',
  'mario-golf': 'sports',
});

export const GAME_LABELS: Readonly<Record<string, string>> = Object.freeze({
  mk64: 'Mario Kart 64',
  dkr: 'Diddy Kong Racing',
  goldeneye: 'GoldenEye 007',
  ssb64: 'Super Smash Bros.',
  'mario-tennis': 'Mario Tennis',
  'mario-golf': 'Mario Golf',
});

export const GENRE_LABELS: Readonly<Record<GameGenre, string>> = Object.freeze({
  racing: 'Racing',
  shooter: 'Shooters',
  fighter: 'Fighters',
  sports: 'Sports',
});

export const EXTENSION_TYPE_LABELS: Readonly<Record<ExtensionType, string>> = Object.freeze({
  'moment-plugin': 'Live plugin',
  bot: 'Bot',
  'bot-modifier': 'Bot plugin',
  'mod-pack': 'Synced mod',
  'booth-mode': 'Photo booth',
  'result-plugin': 'Result plugin',
});

const VALID_TYPES = new Set<ExtensionType>([
  'moment-plugin',
  'bot',
  'bot-modifier',
  'mod-pack',
  'booth-mode',
  'result-plugin',
]);
const VALID_GENRES = new Set<GameGenre>(['racing', 'shooter', 'fighter', 'sports']);
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

export function genreForGame(game: string | null | undefined): GameGenre | null {
  if (typeof game !== 'string') return null;
  return GAME_GENRE_MAP[game] ?? null;
}

export function matchesExtensionScope(scope: ExtensionScope, game: string | null | undefined): boolean {
  if (!scope || typeof scope !== 'object') return false;
  if (scope.kind === 'all') return true;
  if (typeof game !== 'string' || !game) return false;
  if (scope.kind === 'games') return scope.games.includes(game);
  if (scope.kind === 'genre') {
    const genre = genreForGame(game);
    return genre !== null && scope.genres.includes(genre);
  }
  return false;
}

export function formatExtensionScope(scope: ExtensionScope): string {
  if (scope.kind === 'all') return 'All games';
  if (scope.kind === 'genre') {
    return scope.genres.map((g) => GENRE_LABELS[g] ?? g).join(' & ');
  }
  return scope.games.map((g) => GAME_LABELS[g] ?? g).join(', ');
}

export function formatExtensionType(type: ExtensionType): string {
  return EXTENSION_TYPE_LABELS[type] ?? type;
}

export function validateExtensionMeta(meta: ExtensionMeta): ExtensionMeta {
  if (!meta || typeof meta !== 'object') throw new TypeError('ExtensionMeta must be an object');
  if (typeof meta.id !== 'string' || !ID_RE.test(meta.id)) {
    throw new TypeError(`Invalid extension id "${String(meta.id)}"`);
  }
  if (typeof meta.name !== 'string' || !meta.name.trim() || meta.name.trim().length > 60) {
    throw new TypeError(`Extension "${meta.id}" requires a name (1..60 chars)`);
  }
  if (typeof meta.summary !== 'string' || !meta.summary.trim() || meta.summary.trim().length > 180) {
    throw new TypeError(`Extension "${meta.id}" requires a summary (1..180 chars)`);
  }
  if (!VALID_TYPES.has(meta.type)) {
    throw new TypeError(`Extension "${meta.id}" has unknown type "${String(meta.type)}"`);
  }
  const s = meta.scope;
  if (!s || typeof s !== 'object') {
    throw new TypeError(`Extension "${meta.id}" requires a scope`);
  }
  if (s.kind === 'genre') {
    if (!Array.isArray(s.genres) || !s.genres.length || s.genres.some((g) => !VALID_GENRES.has(g))) {
      throw new TypeError(`Extension "${meta.id}" has invalid genre scope`);
    }
  } else if (s.kind === 'games') {
    if (!Array.isArray(s.games) || !s.games.length || s.games.some((g) => typeof g !== 'string' || !g.trim())) {
      throw new TypeError(`Extension "${meta.id}" has invalid games scope`);
    }
  } else if (s.kind !== 'all') {
    throw new TypeError(`Extension "${meta.id}" has unknown scope kind`);
  }
  return meta;
}
