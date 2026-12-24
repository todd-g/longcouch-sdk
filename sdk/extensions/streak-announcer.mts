// Built-in reference MomentPlugin: tracks live per-round streaks, comebacks,
// fastest laps, and back-and-forth rivalries from rollback-confirmed moments.
// Zero emulator, camera, or network access — requests only banners, clip marks,
// chimes, and haptics through the host's MomentPluginContext.
import type { ConfirmedMoment, MomentPlugin, MomentPluginContext } from './moments.mts';
import type { ExtensionMeta } from './manifest.mts';

export const STREAK_ANNOUNCER_META: ExtensionMeta = Object.freeze<ExtensionMeta>({
  id: 'streak-announcer',
  name: 'Streak Announcer',
  summary:
    'Calls out three tags or KOs in a row, players who keep getting each other, a lead won back, and a new fastest lap.',
  type: 'moment-plugin',
  scope: { kind: 'all' },
  defaultEnabled: true,
  author: 'Long Couch',
  version: '1.0.0',
  tags: ['commentary', 'clips', 'streaks'],
});

export interface StreakAnnouncerOptions {
  readonly id?: string;
  readonly streakThreshold?: number;
  readonly unstoppableThreshold?: number;
  readonly rivalrySwaps?: number;
}

const isValidLapMs = (ms: number): boolean => Number.isSafeInteger(ms) && ms > 0 && ms <= 600000;

function formatLap(ms: number): string | null {
  if (!isValidLapMs(ms)) return null;
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  return Math.floor(ms / 60000) + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0');
}

function pairKey(a: number, b: number): number {
  return a < b ? a * 65536 + b : b * 65536 + a;
}

export function createStreakAnnouncerPlugin(options: StreakAnnouncerOptions = {}): MomentPlugin {
  const id = options.id ?? 'streak-announcer';
  const streakThreshold = options.streakThreshold ?? 3;
  const unstoppableThreshold = options.unstoppableThreshold ?? 5;
  const rivalrySwaps = options.rivalrySwaps ?? 3;

  const streaks = new Map<number, number>();
  const lostLead = new Set<number>();
  const pairExchanges = new Map<number, { lastActor: number; swaps: number; announced: boolean }>();
  let bestLapMs = Infinity;

  function reset(): void {
    streaks.clear();
    lostLead.clear();
    pairExchanges.clear();
    bestLapMs = Infinity;
  }

  function recordExchange(
    actor: number,
    opponent: number,
    actorName: string,
    opponentName: string,
    ctx: MomentPluginContext,
  ): boolean {
    const key = pairKey(actor, opponent);
    const prev = pairExchanges.get(key);
    if (!prev) {
      pairExchanges.set(key, { lastActor: actor, swaps: 1, announced: false });
      return false;
    }
    if (prev.lastActor !== actor) {
      prev.lastActor = actor;
      prev.swaps++;
    }
    if (!prev.announced && prev.swaps >= rivalrySwaps) {
      prev.announced = true;
      const text = `Rivalry heating up: ${actorName} vs ${opponentName}!`;
      ctx.banner(text, 'rivalry');
      ctx.clipMark(text, 'rivalry');
      ctx.sound('rivalry');
      return true;
    }
    return false;
  }

  return {
    id,
    meta: STREAK_ANNOUNCER_META,
    onRoundStart() {
      reset();
    },
    onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext) {
      if (moment.kind === 'match.completed') {
        reset();
        return;
      }

      // 1. Kill / KO streaks & combat rivalries.
      if (moment.kind === 'kill' || moment.kind === 'ko') {
        if (moment.on !== null) streaks.set(moment.on, 0);
        if (moment.by !== null && moment.by !== moment.on && moment.byLabel) {
          const next = (streaks.get(moment.by) ?? 0) + 1;
          streaks.set(moment.by, next);
          const verb = moment.kind === 'ko' ? 'KO' : 'tag';
          const isYou = moment.byLabel === 'You';
          if (next === unstoppableThreshold) {
            const text = `${moment.byLabel} ${isYou ? 'are' : 'is'} UNSTOPPABLE (${next} ${verb}s in a row)!`;
            ctx.banner(text, 'streak');
            ctx.clipMark(text, 'streak');
            ctx.sound('streak');
            ctx.haptic('streak');
            return;
          }
          if (next === streakThreshold) {
            const text = `${moment.byLabel} ${isYou ? 'are' : 'is'} on a ${next}-${verb} rampage!`;
            ctx.banner(text, 'streak');
            ctx.clipMark(text, 'streak');
            ctx.sound('streak');
            ctx.haptic('streak');
            return;
          }
          if (moment.on !== null && moment.onLabel) {
            recordExchange(moment.by, moment.on, moment.byLabel, moment.onLabel, ctx);
          }
        }
        return;
      }

      // 2. Comeback lead & racing rivalries.
      if (moment.kind === 'lead' && moment.by !== null && moment.on !== null && moment.byLabel && moment.onLabel) {
        if (moment.by === moment.on) return;
        lostLead.add(moment.on);
        const wasComeback = lostLead.has(moment.by);
        if (wasComeback) {
          lostLead.delete(moment.by);
          const verb = moment.byLabel === 'You' ? 'reclaim' : 'reclaims';
          const text = `Comeback lead! ${moment.byLabel} ${verb} 1st!`;
          ctx.banner(text, 'comeback');
          ctx.clipMark(text, 'comeback');
          ctx.sound('comeback');
          return;
        }
        recordExchange(moment.by, moment.on, moment.byLabel, moment.onLabel, ctx);
        return;
      }

      // 3. New fastest lap in the round (after a baseline lap has been set).
      if (moment.kind === 'lap' && moment.by !== null && moment.byLabel && moment.n !== null) {
        const ms = moment.n;
        if (!isValidLapMs(ms)) return;
        if (bestLapMs === Infinity) {
          bestLapMs = ms;
          return;
        }
        if (ms < bestLapMs) {
          bestLapMs = ms;
          ctx.banner(`New fastest lap! ${moment.byLabel} · ${formatLap(ms)}`, 'fastest-lap');
        }
      }
    },
    close() {
      reset();
    },
  };
}

export default createStreakAnnouncerPlugin;
