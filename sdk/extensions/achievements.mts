// Rollback-safe Casual Achievements & Couch Awards engine for Long Couch SDK.
// Tracks live round awards from confirmed gameplay moments and settled match
// awards from MatchResult records without touching emulator memory, media
// handles, clocks, randomness, or network sockets.
import type { MatchResult, Moment, PlayerResult } from '../results/types.ts';
import type { ConfirmedMoment, MomentPlugin, MomentPluginContext } from './moments.mts';
import {
  matchesExtensionScope,
  validateExtensionMeta,
  type ExtensionMeta,
  type ExtensionScope,
  type GameGenre,
} from './manifest.mts';

export type AchievementTier = 'night' | 'milestone';

export type AchievementFrequency = 'round' | 'match' | 'session' | 'ever';

export interface AchievementUnlock {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly tier: AchievementTier;
  readonly seat: number | null;
  readonly actorLabel: string | null;
  readonly game: string;
  readonly frame: number;
  readonly matchId: string;
  readonly roundId: string;
  readonly icon?: string;
}

/**
 * Optional synchronous host persistence/observer adapter.
 * Every call is wrapped by the engine so host storage faults never crash or
 * retire the plugin on the moment bus.
 */
export interface AchievementStore {
  hasUnlocked(id: string, seat: number | null): boolean;
  recordUnlock(unlock: AchievementUnlock): void;
}

export interface AchievementRuleMatch {
  readonly seat: number | null;
  readonly actorLabel?: string | null;
}

export type AchievementRuleResult =
  | AchievementRuleMatch
  | readonly AchievementRuleMatch[]
  | null
  | undefined;

export interface AchievementRoundState {
  readonly roundStart: number;
  readonly firstStrikeCount: number;
  readonly heaterSeat: number | null;
  readonly heaterStreak: number;
  readonly currentLap: number;
  readonly lapsBySeat: ReadonlyMap<number, number>;
  readonly currentLeader: number | null;
  readonly lateLeadTaker: number | null;
  readonly finishCount: number;
  readonly momentCount: number;
  readonly lateRoundFrames: number;
}

export interface AchievementSessionState {
  readonly matchesCompleted: number;
  readonly winStreaks: ReadonlyMap<number, number>;
  readonly humanSeats: ReadonlySet<number> | null;
}

export interface AchievementRule {
  readonly id: string;
  readonly name: string;
  readonly summary: string;
  readonly tier: AchievementTier;
  readonly scope: ExtensionScope;
  readonly icon?: string;
  readonly haptic?: string | false;
  readonly sound?: string | false;
  readonly clipMark?: boolean;
  readonly oncePer: AchievementFrequency;
  readonly onMoment?: (
    moment: ConfirmedMoment,
    state: Readonly<AchievementRoundState>,
  ) => AchievementRuleResult;
  readonly onResult?: (
    result: MatchResult,
    state: Readonly<AchievementSessionState>,
  ) => AchievementRuleResult;
}

export interface EvaluateResultContext {
  readonly frame?: number;
  readonly matchId?: string;
  readonly roundId?: string;
  readonly actorLabel?:
    | ((port: number, frame: number) => string | null)
    | string
    | null;
  readonly humanSeats?: readonly number[] | ReadonlySet<number>;
}

export interface CasualAchievementsOptions {
  readonly id?: string;
  readonly rules?: readonly AchievementRule[];
  readonly extraRules?: readonly AchievementRule[];
  readonly store?: AchievementStore;
  readonly onUnlock?: (unlock: AchievementUnlock) => void;
  readonly lateRoundFrames?: number;
  readonly genreForGame?: (game: string) => GameGenre | null;
}

export interface CasualAchievementsPlugin extends MomentPlugin {
  evaluateResult(
    result: MatchResult,
    context?: EvaluateResultContext,
  ): readonly AchievementUnlock[];
  unlocks(): readonly AchievementUnlock[];
  reset(): void;
}

const ALL_GAMES_SCOPE: ExtensionScope = Object.freeze({ kind: 'all' });

export const DEFAULT_LATE_ROUND_FRAMES = 3600;
export const PHOTO_FINISH_MAX_MARGIN_MS = 250;

export const CASUAL_ACHIEVEMENTS_META: ExtensionMeta = validateExtensionMeta(
  Object.freeze<ExtensionMeta>({
    id: 'casual-achievements',
    name: 'Casual Achievements',
    summary:
      'Celebrates couch-night awards and cross-game milestones from confirmed live moments and settled match results.',
    type: 'moment-plugin',
    scope: ALL_GAMES_SCOPE,
    defaultEnabled: true,
    author: 'Long Couch',
    version: '1.0.0',
    tags: Object.freeze(['achievements', 'awards', 'clips', 'couch-night']),
  }),
);

const EMPTY_UNLOCKS: readonly AchievementUnlock[] = Object.freeze([]);

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && (value | 0) === value && value >= 0 && value <= 15;
}

function readFinishTimeMs(player: PlayerResult): number | null {
  const stats = player.stats;
  if (!stats || typeof stats !== 'object') return null;
  const raw =
    typeof stats.finishTimeMs === 'number'
      ? stats.finishTimeMs
      : typeof stats.timeMs === 'number'
        ? stats.timeMs
        : null;
  return raw !== null && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function isHumanPlayer(player: PlayerResult, humanSeats: ReadonlySet<number> | null): boolean {
  if (!isValidPort(player.port)) return false;
  if (humanSeats !== null) return humanSeats.has(player.port);
  const stats = player.stats;
  if (stats && typeof stats === 'object') {
    if (stats.human === 0 || stats.isBot === 1 || stats.bot === 1 || stats.cpu === 1) {
      return false;
    }
  }
  return true;
}

function trailedInSecondHalf(timeline: readonly Moment[], winnerMask: number): boolean {
  if (!timeline.length || winnerMask === 0) return false;

  let maxF = 0;
  for (let i = 0; i < timeline.length; i++) {
    const f = timeline[i]!.f;
    if (typeof f === 'number' && Number.isFinite(f) && f > maxF) maxF = f;
  }

  const useIndexFallback = maxF <= 0;
  const midpointF = maxF / 2;
  const midpointIndex = timeline.length >> 1;

  let leader: number | null = null;
  for (let i = 0; i < timeline.length; i++) {
    const m = timeline[i]!;
    const f = typeof m.f === 'number' && Number.isFinite(m.f) ? m.f : 0;
    const afterMidpoint = useIndexFallback ? i > midpointIndex : f > midpointF;
    const inSecondHalf = useIndexFallback ? i >= midpointIndex : f >= midpointF;

    if (afterMidpoint && leader !== null && (winnerMask & (1 << leader)) === 0) {
      return true;
    }
    if (m.kind === 'lead') {
      if (afterMidpoint && isValidPort(m.on) && (winnerMask & (1 << m.on)) === 0) {
        return true;
      }
      if (isValidPort(m.by) && m.by !== m.on) {
        leader = m.by;
      } else if (m.by === null && isValidPort(m.on) && leader === m.on) {
        leader = null;
      }
      if (inSecondHalf && leader !== null && (winnerMask & (1 << leader)) === 0) {
        return true;
      }
    }
  }

  return leader !== null && (winnerMask & (1 << leader)) === 0;
}

export const DEFAULT_CASUAL_ACHIEVEMENTS: readonly AchievementRule[] = Object.freeze([
  Object.freeze<AchievementRule>({
    id: 'first-strike',
    name: 'First Strike',
    summary: 'Scored the first tag or lead change of the round.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'bolt',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'round',
    onMoment(moment, state) {
      if (moment.kind !== 'kill' && moment.kind !== 'lead') return null;
      if (moment.by === null || moment.by === moment.on) return null;
      if (state.firstStrikeCount !== 1) return null;
      return { seat: moment.by, actorLabel: moment.byLabel };
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'on-a-heater',
    name: 'On a Heater',
    summary: 'Landed 3 consecutive kills or aces in a single round.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'flame',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'round',
    onMoment(moment, state) {
      if (moment.kind !== 'kill' && moment.kind !== 'ace') return null;
      if (moment.by === null) return null;
      if (moment.kind === 'kill' && moment.by === moment.on) return null;
      if (state.heaterSeat !== moment.by || state.heaterStreak < 3) return null;
      return { seat: moment.by, actorLabel: moment.byLabel };
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'highlight-shot',
    name: 'Highlight Shot',
    summary: 'Pulled off an ace, eagle, or hole-in-one.',
    tier: 'milestone',
    scope: ALL_GAMES_SCOPE,
    icon: 'spark',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'match',
    onMoment(moment) {
      if (moment.kind !== 'ace' && moment.kind !== 'eagle' && moment.kind !== 'holeInOne') {
        return null;
      }
      if (moment.by === null) return null;
      return { seat: moment.by, actorLabel: moment.byLabel };
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'final-stretch-pass',
    name: 'Final Stretch Pass',
    summary: 'Took the lead late in the round and held it across the finish line.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'flag',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'match',
    onMoment(moment, state) {
      if (moment.kind !== 'finish' || moment.by === null) return null;
      const isFirstPlace =
        moment.n === 1 || ((moment.n === null || moment.n > 16) && state.finishCount === 0);
      if (!isFirstPlace) return null;
      if (state.lateLeadTaker !== moment.by || state.currentLeader !== moment.by) return null;
      return { seat: moment.by, actorLabel: moment.byLabel };
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'photo-finish',
    name: 'Photo Finish',
    summary: 'Won 1st place by 250 ms or less.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'stopwatch',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'match',
    onResult(result) {
      if (!result.winners.length) return null;
      let first: PlayerResult | undefined;
      let second: PlayerResult | undefined;
      const players = result.players;
      for (let i = 0; i < players.length; i++) {
        const p = players[i]!;
        if (p.place === 1 && first === undefined) first = p;
        else if (p.place === 2 && second === undefined) second = p;
        if (first !== undefined && second !== undefined) break;
      }
      if (!first || !second || !isValidPort(first.port)) return null;
      if (!result.winners.includes(first.port)) return null;
      const firstMs = readFinishTimeMs(first);
      const secondMs = readFinishTimeMs(second);
      if (firstMs === null || secondMs === null) return null;
      const margin = secondMs - firstMs;
      if (margin < 0 || margin > PHOTO_FINISH_MAX_MARGIN_MS) return null;
      return { seat: first.port };
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'comeback-kid',
    name: 'Comeback Kid',
    summary: 'Trailed in the second half and still took the win.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'trophy',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'match',
    onResult(result) {
      if (!result.timeline || !result.timeline.length || !result.winners.length) return null;
      let winnerMask = 0;
      const rawWinners = result.winners;
      for (let i = 0; i < rawWinners.length; i++) {
        const w = rawWinners[i]!;
        if (isValidPort(w)) winnerMask |= 1 << w;
      }
      if (winnerMask === 0) return null;
      if (!trailedInSecondHalf(result.timeline, winnerMask)) return null;
      if (rawWinners.length === 1) return { seat: rawWinners[0]! };
      const out: AchievementRuleMatch[] = [];
      for (let i = 0; i < rawWinners.length; i++) {
        const w = rawWinners[i]!;
        if (isValidPort(w)) out.push({ seat: w });
      }
      return out;
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'three-peat',
    name: 'Three-Peat',
    summary: 'Won 3 consecutive matches in the same session.',
    tier: 'night',
    scope: ALL_GAMES_SCOPE,
    icon: 'crown',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'session',
    onResult(result, state) {
      const winners = result.winners;
      let single: AchievementRuleMatch | null = null;
      let matches: AchievementRuleMatch[] | null = null;
      for (let i = 0; i < winners.length; i++) {
        const seat = winners[i]!;
        if (!isValidPort(seat)) continue;
        if ((state.winStreaks.get(seat) ?? 0) >= 3) {
          const hit = { seat };
          if (single === null) {
            single = hit;
          } else {
            if (matches === null) matches = [single];
            matches.push(hit);
          }
        }
      }
      return matches ?? single;
    },
  }),
  Object.freeze<AchievementRule>({
    id: 'full-couch',
    name: 'Full Couch',
    summary: 'Completed a match with 4 or more human players.',
    tier: 'milestone',
    scope: ALL_GAMES_SCOPE,
    icon: 'couch',
    haptic: 'achievement',
    sound: 'achievement',
    clipMark: true,
    oncePer: 'ever',
    onResult(result, state) {
      let seenMask = 0;
      let count = 0;
      const players = result.players;
      for (let i = 0; i < players.length; i++) {
        const player = players[i]!;
        if (isHumanPlayer(player, state.humanSeats)) {
          const bit = 1 << player.port;
          if ((seenMask & bit) === 0) {
            seenMask |= bit;
            if (++count >= 4) return { seat: null, actorLabel: null };
          }
        }
      }
      return null;
    },
  }),
]);

const BUILTIN_RULES_SET = new Set<AchievementRule>(DEFAULT_CASUAL_ACHIEVEMENTS);

function seatKey(seat: number | null): string {
  return seat === null ? 'global' : String(seat);
}

function displayActorName(seat: number | null, actorLabel: string | null): string | null {
  if (actorLabel && actorLabel.trim()) return actorLabel.trim();
  if (seat !== null) return 'Player ' + (seat + 1);
  return null;
}

function formatUnlockBanner(unlock: AchievementUnlock, totalUnlocked: number): string {
  const actor = displayActorName(unlock.seat, unlock.actorLabel);
  const suffix = totalUnlocked > 1 ? ` (+${totalUnlocked - 1} more)` : '';
  return actor ? `${actor} unlocked ${unlock.name}${suffix}!` : `Unlocked ${unlock.name}${suffix}!`;
}

function buildUnlockRecord(
  rule: AchievementRule,
  seat: number | null,
  actorLabel: string | null,
  game: string,
  frame: number,
  matchId: string,
  roundId: string,
): AchievementUnlock {
  const record: AchievementUnlock =
    rule.icon !== undefined
      ? {
          id: rule.id,
          name: rule.name,
          summary: rule.summary,
          tier: rule.tier,
          seat,
          actorLabel,
          game,
          frame,
          matchId,
          roundId,
          icon: rule.icon,
        }
      : {
          id: rule.id,
          name: rule.name,
          summary: rule.summary,
          tier: rule.tier,
          seat,
          actorLabel,
          game,
          frame,
          matchId,
          roundId,
        };
  return Object.freeze(record);
}

function safeHasUnlocked(
  store: AchievementStore | undefined,
  id: string,
  seat: number | null,
): boolean {
  if (!store) return false;
  try {
    return Boolean(store.hasUnlocked(id, seat));
  } catch {
    return false;
  }
}

function safeRecordUnlock(store: AchievementStore | undefined, unlock: AchievementUnlock): void {
  if (!store) return;
  try {
    store.recordUnlock(unlock);
  } catch {}
}

function safeNotifyUnlock(
  onUnlock: ((unlock: AchievementUnlock) => void) | undefined,
  unlock: AchievementUnlock,
): void {
  if (!onUnlock) return;
  try {
    onUnlock(unlock);
  } catch {}
}

function resolveResultActorLabel(
  actorLabel: EvaluateResultContext['actorLabel'],
  seat: number | null,
  frame: number,
): string | null {
  if (seat === null) return null;
  if (typeof actorLabel === 'function') {
    try {
      const value = actorLabel(seat, frame);
      return typeof value === 'string' && value.trim() ? value : null;
    } catch {
      return null;
    }
  }
  if (typeof actorLabel === 'string' && actorLabel.trim()) return actorLabel;
  return null;
}

function resolveResultFrame(result: MatchResult, context?: EvaluateResultContext): number {
  if (
    context &&
    typeof context.frame === 'number' &&
    Number.isSafeInteger(context.frame) &&
    context.frame >= 0
  ) {
    return context.frame;
  }
  let maxF = 0;
  if (result.timeline) {
    for (let i = 0; i < result.timeline.length; i++) {
      const f = result.timeline[i]!.f;
      if (typeof f === 'number' && Number.isSafeInteger(f) && f > maxF) maxF = f;
    }
  }
  return maxF;
}

function makePluginMeta(id: string): ExtensionMeta {
  if (id === CASUAL_ACHIEVEMENTS_META.id) return CASUAL_ACHIEVEMENTS_META;
  return validateExtensionMeta(
    Object.freeze<ExtensionMeta>({
      ...CASUAL_ACHIEVEMENTS_META,
      id,
    }),
  );
}

export function createCasualAchievementsPlugin(
  options: CasualAchievementsOptions = {},
): CasualAchievementsPlugin {
  const id = options.id ?? CASUAL_ACHIEVEMENTS_META.id;
  const meta = makePluginMeta(id);
  const rules: readonly AchievementRule[] =
    options.rules === undefined && options.extraRules === undefined
      ? DEFAULT_CASUAL_ACHIEVEMENTS
      : Object.freeze([...(options.rules ?? DEFAULT_CASUAL_ACHIEVEMENTS), ...(options.extraRules ?? [])]);
  const momentRules: AchievementRule[] = [];
  const resultRules: AchievementRule[] = [];
  let hasCustomMomentRule = false;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i]!;
    if (r.onMoment) {
      momentRules.push(r);
      if (!BUILTIN_RULES_SET.has(r)) hasCustomMomentRule = true;
    }
    if (r.onResult) resultRules.push(r);
  }
  const store = options.store;
  const onUnlock = options.onUnlock;
  const lateRoundFrames =
    typeof options.lateRoundFrames === 'number' &&
    Number.isSafeInteger(options.lateRoundFrames) &&
    options.lateRoundFrames >= 0
      ? options.lateRoundFrames
      : DEFAULT_LATE_ROUND_FRAMES;
  const customGenreForGame = options.genreForGame;

  // Per-round live state (reset in onRoundStart and close).
  let roundStart = 0;
  let firstStrikeCount = 0;
  let heaterSeat: number | null = null;
  let heaterStreak = 0;
  let currentLap = 0;
  const lapsBySeat = new Map<number, number>();
  let currentLeader: number | null = null;
  let lateLeadTaker: number | null = null;
  let finishCount = 0;
  let momentCount = 0;
  let lastMatchId: string | null = null;
  let lastGeneration = -1;
  let lastSeq = 0;

  // Session state (preserved across rounds and across bus.close(), cleared by reset()).
  let matchesCompleted = 0;
  const winStreaks = new Map<number, number>();
  const evaluatedMatchIds = new Set<string>();

  // Deduplication sets by oncePer frequency.
  const roundUnlocked = new Set<string>();
  const matchUnlocked = new Set<string>();
  const sessionUnlocked = new Set<string>();
  const everUnlocked = new Set<string>();

  // Ordered log of live + settled result unlocks.
  const recordedUnlocks: AchievementUnlock[] = [];

  function resetRoundState(nextRoundStart = 0): void {
    roundStart = nextRoundStart;
    firstStrikeCount = 0;
    heaterSeat = null;
    heaterStreak = 0;
    currentLap = 0;
    lapsBySeat.clear();
    currentLeader = null;
    lateLeadTaker = null;
    finishCount = 0;
    momentCount = 0;
    roundUnlocked.clear();
  }

  function reset(): void {
    resetRoundState(0);
    lastMatchId = null;
    lastGeneration = -1;
    lastSeq = 0;
    matchesCompleted = 0;
    winStreaks.clear();
    evaluatedMatchIds.clear();
    matchUnlocked.clear();
    sessionUnlocked.clear();
    everUnlocked.clear();
    recordedUnlocks.length = 0;
  }

  function ruleMatchesGame(scope: ExtensionScope, game: string): boolean {
    if (scope.kind === 'genre' && customGenreForGame) {
      if (!game) return false;
      const genre = customGenreForGame(game);
      if (genre !== null) return scope.genres.includes(genre);
    }
    return matchesExtensionScope(scope, game);
  }

  function dedupeKey(
    rule: AchievementRule,
    seat: number | null,
    matchId: string,
    roundId: string,
  ): string {
    const s = seatKey(seat);
    switch (rule.oncePer) {
      case 'round':
        return `${rule.id}|${s}|${matchId}|${roundId}`;
      case 'match':
        return `${rule.id}|${s}|${matchId}`;
      case 'session':
      case 'ever':
        return `${rule.id}|${s}`;
    }
  }

  function isAlreadyUnlocked(
    rule: AchievementRule,
    seat: number | null,
    matchId: string,
    roundId: string,
  ): boolean {
    const key = dedupeKey(rule, seat, matchId, roundId);
    switch (rule.oncePer) {
      case 'round':
        return roundUnlocked.has(key);
      case 'match':
        return matchUnlocked.has(key);
      case 'session':
        return sessionUnlocked.has(key);
      case 'ever':
        return everUnlocked.has(key) || safeHasUnlocked(store, rule.id, seat);
    }
  }

  function markUnlocked(
    rule: AchievementRule,
    seat: number | null,
    matchId: string,
    roundId: string,
  ): void {
    const key = dedupeKey(rule, seat, matchId, roundId);
    switch (rule.oncePer) {
      case 'round':
        roundUnlocked.add(key);
        break;
      case 'match':
        matchUnlocked.add(key);
        break;
      case 'session':
        sessionUnlocked.add(key);
        break;
      case 'ever':
        everUnlocked.add(key);
        break;
    }
  }

  function updateRoundStateBeforeRules(moment: ConfirmedMoment): void {
    momentCount++;

    if (moment.kind === 'kill' || moment.kind === 'lead') {
      if (moment.by !== null && moment.by !== moment.on) {
        firstStrikeCount++;
      }
    }

    if (moment.kind === 'kill' || moment.kind === 'ace') {
      if (moment.by === null || (moment.kind === 'kill' && moment.by === moment.on)) {
        heaterSeat = null;
        heaterStreak = 0;
      } else if (heaterSeat === moment.by) {
        heaterStreak++;
      } else {
        heaterSeat = moment.by;
        heaterStreak = 1;
      }
    }

    if (moment.kind === 'lap') {
      if (
        moment.n !== null &&
        Number.isSafeInteger(moment.n) &&
        moment.n >= 1 &&
        moment.n <= 20
      ) {
        const lapNum = moment.n;
        if (moment.by !== null) {
          lapsBySeat.set(moment.by, Math.max(lapsBySeat.get(moment.by) ?? 0, lapNum));
        }
        if (lapNum > currentLap) currentLap = lapNum;
      } else if (moment.by !== null) {
        const nextLap = (lapsBySeat.get(moment.by) ?? 0) + 1;
        lapsBySeat.set(moment.by, nextLap);
        if (nextLap > currentLap) currentLap = nextLap;
      } else {
        currentLap++;
      }
    }

    if (moment.kind === 'lead') {
      if (moment.by !== null && moment.by !== moment.on) {
        currentLeader = moment.by;
        const elapsed = moment.frame - moment.roundStart;
        const isLate = currentLap >= 2 || (currentLap === 0 && elapsed >= lateRoundFrames);
        lateLeadTaker = isLate ? moment.by : null;
      } else if (moment.by === null && moment.on !== null) {
        if (currentLeader === moment.on) currentLeader = null;
        if (lateLeadTaker === moment.on) lateLeadTaker = null;
      }
    }
  }

  // Mutable state view reused across moments for pure built-in rules (zero per-moment freeze allocation).
  const liveRoundState = {
    roundStart: 0,
    firstStrikeCount: 0,
    heaterSeat: null as number | null,
    heaterStreak: 0,
    currentLap: 0,
    lapsBySeat,
    currentLeader: null as number | null,
    lateLeadTaker: null as number | null,
    finishCount: 0,
    momentCount: 0,
    lateRoundFrames,
  };

  function syncRoundStateView(): Readonly<AchievementRoundState> {
    if (hasCustomMomentRule) {
      return Object.freeze({
        roundStart,
        firstStrikeCount,
        heaterSeat,
        heaterStreak,
        currentLap,
        lapsBySeat,
        currentLeader,
        lateLeadTaker,
        finishCount,
        momentCount,
        lateRoundFrames,
      });
    }
    liveRoundState.roundStart = roundStart;
    liveRoundState.firstStrikeCount = firstStrikeCount;
    liveRoundState.heaterSeat = heaterSeat;
    liveRoundState.heaterStreak = heaterStreak;
    liveRoundState.currentLap = currentLap;
    liveRoundState.currentLeader = currentLeader;
    liveRoundState.lateLeadTaker = lateLeadTaker;
    liveRoundState.finishCount = finishCount;
    liveRoundState.momentCount = momentCount;
    return liveRoundState;
  }

  function onRoundStart(nextRoundStart: number): void {
    resetRoundState(nextRoundStart);
  }

  function onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext): void {
    if (
      moment.matchId === lastMatchId &&
      moment.generation === lastGeneration &&
      moment.seq <= lastSeq
    ) {
      return;
    }
    lastMatchId = moment.matchId;
    lastGeneration = moment.generation;
    lastSeq = moment.seq;

    const kind = moment.kind;
    if (kind === 'match.completed') {
      resetRoundState(moment.roundStart);
      return;
    }

    // @ref LLP 0001#d6 — derive all state from confirmed moment frames and order, never wall clocks.
    updateRoundStateBeforeRules(moment);

    // When only built-in moment rules are active, skip rule dispatch on non-triggering kinds
    // (state updates like `lap` and `momentCount` have already been applied above).
    if (
      !hasCustomMomentRule &&
      kind !== 'kill' &&
      kind !== 'lead' &&
      kind !== 'ace' &&
      kind !== 'eagle' &&
      kind !== 'holeInOne' &&
      kind !== 'finish'
    ) {
      return;
    }

    const state = syncRoundStateView();

    let matched: Array<{ readonly rule: AchievementRule; readonly unlock: AchievementUnlock }> | null = null;

    for (let i = 0; i < momentRules.length; i++) {
      const rule = momentRules[i]!;
      if (rule.scope.kind !== 'all' && !ruleMatchesGame(rule.scope, moment.game)) continue;
      const raw = rule.onMoment!(moment, state);
      if (!raw) continue;
      if (Array.isArray(raw)) {
        for (let j = 0; j < raw.length; j++) {
          const hit = raw[j] as AchievementRuleMatch;
          const seat = hit.seat === null ? null : isValidPort(hit.seat) ? hit.seat : null;
          if (hit.seat !== null && seat === null) continue;
          if (isAlreadyUnlocked(rule, seat, moment.matchId, moment.roundId)) continue;
          markUnlocked(rule, seat, moment.matchId, moment.roundId);
          const actorLabel =
            hit.actorLabel !== undefined
              ? hit.actorLabel
              : seat !== null && seat === moment.by
                ? moment.byLabel
                : null;
          const unlock = buildUnlockRecord(
            rule,
            seat,
            actorLabel,
            moment.game,
            moment.frame,
            moment.matchId,
            moment.roundId,
          );
          if (matched === null) matched = [{ rule, unlock }];
          else matched.push({ rule, unlock });
        }
      } else {
        const hit = raw as AchievementRuleMatch;
        const seat = hit.seat === null ? null : isValidPort(hit.seat) ? hit.seat : null;
        if (hit.seat !== null && seat === null) continue;
        if (isAlreadyUnlocked(rule, seat, moment.matchId, moment.roundId)) continue;
        markUnlocked(rule, seat, moment.matchId, moment.roundId);
        const actorLabel =
          hit.actorLabel !== undefined
            ? hit.actorLabel
            : seat !== null && seat === moment.by
              ? moment.byLabel
              : null;
        const unlock = buildUnlockRecord(
          rule,
          seat,
          actorLabel,
          moment.game,
          moment.frame,
          moment.matchId,
          moment.roundId,
        );
        if (matched === null) matched = [{ rule, unlock }];
        else matched.push({ rule, unlock });
      }
    }

    if (kind === 'finish') {
      finishCount++;
    }

    if (matched === null) return;

    // @ref LLP 0001#d5 — history rebuilds state and dedupe latches without emitting live effects or observer notifications.
    if (moment.delivery === 'history') {
      return;
    }

    // Choose primary unlock for the bus's single-slot presentation cues (milestone outranks night).
    const hits = matched as Array<{ readonly rule: AchievementRule; readonly unlock: AchievementUnlock }>;
    let primaryIndex = 0;
    for (let i = 0; i < hits.length; i++) {
      if (hits[i]!.rule.tier === 'milestone') {
        primaryIndex = i;
        break;
      }
    }
    const primary = hits[primaryIndex]!;
    const bannerText = formatUnlockBanner(primary.unlock, hits.length);

    ctx.banner(bannerText, 'achievement');
    if (primary.rule.sound !== false) {
      ctx.sound(primary.rule.sound ?? 'achievement');
    }
    if (primary.rule.haptic !== false) {
      ctx.haptic(primary.rule.haptic ?? 'achievement', primary.unlock.seat);
    }
    if (primary.rule.clipMark !== false) {
      ctx.clipMark(bannerText, 'achievement');
    }

    for (let i = 0; i < hits.length; i++) {
      const unlock = hits[i]!.unlock;
      recordedUnlocks.push(unlock);
      safeRecordUnlock(store, unlock);
      safeNotifyUnlock(onUnlock, unlock);
    }
  }

  function evaluateResult(
    result: MatchResult,
    context?: EvaluateResultContext,
  ): readonly AchievementUnlock[] {
    if (!result || typeof result !== 'object' || typeof result.game !== 'string') {
      return EMPTY_UNLOCKS;
    }

    const explicitMatchId =
      context && typeof context.matchId === 'string' && context.matchId.trim()
        ? context.matchId
        : null;
    if (explicitMatchId !== null && evaluatedMatchIds.has(explicitMatchId)) {
      return EMPTY_UNLOCKS;
    }

    matchesCompleted++;
    const matchId = explicitMatchId ?? `match-${matchesCompleted}`;
    evaluatedMatchIds.add(matchId);

    const roundId =
      context && typeof context.roundId === 'string' && context.roundId.trim()
        ? context.roundId
        : 'final';
    const frame = resolveResultFrame(result, context);

    // Update consecutive win streaks for the session while preserving winners insertion order.
    let winnerMask = 0;
    const winners = Array.isArray(result.winners) ? result.winners : null;
    if (winners !== null) {
      for (let i = 0; i < winners.length; i++) {
        const w = winners[i]!;
        if (isValidPort(w)) winnerMask |= 1 << w;
      }
    }
    for (const seat of winStreaks.keys()) {
      if ((winnerMask & (1 << seat)) === 0) winStreaks.set(seat, 0);
    }
    if (winnerMask !== 0 && winners !== null) {
      let appliedMask = 0;
      for (let i = 0; i < winners.length; i++) {
        const w = winners[i]!;
        if (!isValidPort(w)) continue;
        const bit = 1 << w;
        if ((appliedMask & bit) !== 0) continue;
        appliedMask |= bit;
        winStreaks.set(w, (winStreaks.get(w) ?? 0) + 1);
      }
    }

    let humanSeats: Set<number> | null = null;
    if (context && context.humanSeats) {
      humanSeats = new Set<number>();
      for (const s of context.humanSeats) {
        if (isValidPort(s)) humanSeats.add(s);
      }
    }

    const sessionState: Readonly<AchievementSessionState> = Object.freeze({
      matchesCompleted,
      winStreaks,
      humanSeats,
    });

    let newlyUnlocked: AchievementUnlock[] | null = null;

    for (let i = 0; i < resultRules.length; i++) {
      const rule = resultRules[i]!;
      if (rule.scope.kind !== 'all' && !ruleMatchesGame(rule.scope, result.game)) continue;
      const raw = rule.onResult!(result, sessionState);
      if (!raw) continue;
      if (Array.isArray(raw)) {
        for (let j = 0; j < raw.length; j++) {
          const hit = raw[j] as AchievementRuleMatch;
          const seat = hit.seat === null ? null : isValidPort(hit.seat) ? hit.seat : null;
          if (hit.seat !== null && seat === null) continue;
          if (isAlreadyUnlocked(rule, seat, matchId, roundId)) continue;
          markUnlocked(rule, seat, matchId, roundId);
          const actorLabel =
            hit.actorLabel !== undefined
              ? hit.actorLabel
              : resolveResultActorLabel(context?.actorLabel, seat, frame);
          const unlock = buildUnlockRecord(rule, seat, actorLabel, result.game, frame, matchId, roundId);
          if (newlyUnlocked === null) newlyUnlocked = [unlock];
          else newlyUnlocked.push(unlock);
          recordedUnlocks.push(unlock);
          safeRecordUnlock(store, unlock);
          safeNotifyUnlock(onUnlock, unlock);
        }
      } else {
        const hit = raw as AchievementRuleMatch;
        const seat = hit.seat === null ? null : isValidPort(hit.seat) ? hit.seat : null;
        if (hit.seat !== null && seat === null) continue;
        if (isAlreadyUnlocked(rule, seat, matchId, roundId)) continue;
        markUnlocked(rule, seat, matchId, roundId);
        const actorLabel =
          hit.actorLabel !== undefined
            ? hit.actorLabel
            : resolveResultActorLabel(context?.actorLabel, seat, frame);
        const unlock = buildUnlockRecord(rule, seat, actorLabel, result.game, frame, matchId, roundId);
        if (newlyUnlocked === null) newlyUnlocked = [unlock];
        else newlyUnlocked.push(unlock);
        recordedUnlocks.push(unlock);
        safeRecordUnlock(store, unlock);
        safeNotifyUnlock(onUnlock, unlock);
      }
    }

    return newlyUnlocked === null ? EMPTY_UNLOCKS : Object.freeze(newlyUnlocked);
  }

  return {
    id,
    meta,
    onRoundStart,
    onMoment,
    evaluateResult,
    unlocks: () => Object.freeze([...recordedUnlocks]),
    reset,
    close() {
      resetRoundState(0);
      lastMatchId = null;
      lastGeneration = -1;
      lastSeq = 0;
    },
  };
}

export default createCasualAchievementsPlugin;
