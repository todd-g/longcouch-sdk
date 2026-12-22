import type { NoteState } from './note.ts';
import type { Mem } from './memory.ts';

export interface PlayerResult {
  readonly port: number;
  readonly place: number | null;
  readonly team: number | null;
  readonly character?: string | null;
  readonly stats: Readonly<Record<string, number>>;
}

export interface Moment {
  /** Frames from the first observation of play. */
  readonly f: number;
  readonly kind: string;
  /** Actor and target ports, if known. */
  readonly by: number | null;
  readonly on: number | null;
  /** Kind-specific value, such as elapsed milliseconds. */
  readonly n: number | null;
}
export type MomentDraft = Omit<Moment, 'f'>;

export interface MatchResult {
  readonly game: string;
  readonly mode: string;
  readonly verified: boolean;
  readonly where?: string | null;
  readonly setup?: Readonly<Record<string, string | number>>;
  readonly players: readonly PlayerResult[];
  readonly winners: readonly number[];
  readonly summary: string | null;
  readonly timeline?: readonly Moment[];
  readonly timelineCut?: boolean;
}
export interface ResultEvent {
  readonly frame: number;
  readonly result: MatchResult;
}

/** What one poll of a game's memory says. */
export type Observation =
  | { readonly phase: 'idle' }
  | { readonly phase: 'play' }
  | { readonly phase: 'final'; readonly result: MatchResult };

/** Display names for the slugs a reader writes. Every slug a reader can emit has an entry. */
export interface GameNames {
  /** The game itself ("Mario Kart 64"). */
  readonly game: string;
  /** By `mode` ("grand-prix" → "Grand Prix"). */
  readonly modes: Readonly<Record<string, string>>;
  /** By `where` slug. */
  readonly where?: Readonly<Record<string, string>>;
  /** By player `character` slug. */
  readonly characters?: Readonly<Record<string, string>>;
  /** By moment `kind` ("kill" → "Kill"). */
  readonly moments?: Readonly<Record<string, string>>;
  /** By player stat key, then by the number, for stats that hold a code (GoldenEye's weapon of choice: { weapon: { 8: 'KF7 Soviet' } }). */
  readonly stats?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** By `setup` key, then by slug value ({ cup: { 'flower-cup': 'Flower Cup' } }). Numbers show as-is. */
  readonly setup?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface GameReader {
  readonly game: string;
  /** How to show what this reader reports. */
  readonly names?: GameNames;
  /**
   * Code words that must be present for this reader's addresses to apply,
   * as [address, word]: instructions that carry an address the reader depends
   * on (a global it reads, or where the game's variables start). A different
   * revision of the ROM moves them, so it fails this check and the reader stays
   * idle instead of reading garbage. Pick words in code that stays loaded for
   * the whole session: a reader whose words get overwritten stops reporting.
   */
  readonly signature: ReadonlyArray<readonly [number, number]>;
  /**
   * One poll. `memo` lives for one match (cleared whenever the match is seen
   * in play), for values that must be taken at the first final read and not
   * re-read while the result settles.
   */
  readonly observe: (mem: Mem, memo: Map<string, number>) => Observation;
  /**
   * Called on every poll while the match is in play (after `observe` says
   * `play`), to notice moments as they happen: compare what memory says now
   * with what `seen` remembers from the last poll, and `emit` the difference.
   * Also called on final polls while the result settles, so the last
   * moments (the winning lap) are seen; never report past the match's end.
   * `seen` lives for the whole match (cleared when a new match starts), unlike
   * `observe`'s memo. Polls are a few frames apart, so read counters and
   * compare them rather than watching for one-frame flags.
   *
   * Return 'restart' (before emitting anything) when memory shows a new match
   * began without the last one finishing: a race quit or retried, counters or
   * the clock gone backwards. The observer drops that match's timeline and
   * calls `watch` again with an empty `seen`, as on a first poll.
   */
  readonly watch?: (mem: Mem, seen: Map<string, number>, emit: (moment: MomentDraft) => void) => void | 'restart';
  /**
   * Moment kinds `watch` emits that are told live, confirmed and in order like
   * any other (a room's live plugins see them), but aren't part of what
   * happened in the match: left out of the result's timeline and not counted
   * against TIMELINE_MAX. GoldenEye's `respawn`.
   */
  readonly passing?: ReadonlySet<string> /**
   * Whether a person, not the console, plays this port in the game as memory
   * says now. Only readers of games that say so have it; without it every
   * port counts as a person's.
   */;
  readonly person?: (mem: Mem, port: number) => boolean;
  /**
   * Keep what `now` will need, from a settled look: called after `observe`
   * (and `watch`) on every look while a match is being watched, whatever the
   * look's phase. It writes only keys that start with `now:` (./kept.ts), so
   * it can never change a moment, a restart or a result; and it removes them
   * when the look can't vouch for the match (a menu, a reset, other teams).
   * The observer removes them too when a look can't be read.
   */
  readonly keep?: (mem: Mem, seen: Map<string, number>) => void;
  /**
   * How many views the game splits its picture into in this match, from what
   * `watch` kept in `seen`: GoldenEye's own player count, which can be more
   * than the people in the room (four set in the game's menu, two playing).
   * A room places a card over a seat's view by this, never by its own seat
   * count. Null when it isn't known. Only readers of split-screen games
   * that say so have it.
   */
  readonly views?: (seen: ReadonlyMap<string, number>) => number | null;
  /**
   * Where the match stands, for a clip saved this instant (web/src/clip-notes):
   * the score, or the place and lap of the player at `port` (null: nobody's
   * seat), from what `keep` kept at the last settled look. It never reads
   * memory: a clip can be saved on any frame, a predicted one too. Asked only
   * when a clip is saved, never on a poll. Null rather than a guess.
   */
  readonly now?: (seen: ReadonlyMap<string, number>, port: number | null) => NoteState | null;
}
