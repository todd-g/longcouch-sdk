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

const isValidLapMs = (ms: number): boolean => ((ms | 0) === ms ? ms > 0 && ms <= 600000 : false);

function formatLap(ms: number): string | null {
  if (!isValidLapMs(ms)) return null;
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  return Math.floor(ms / 60000) + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0');
}

export function createStreakAnnouncerPlugin(options: StreakAnnouncerOptions = {}): MomentPlugin {
  const id = options.id ?? 'streak-announcer';
  const streakThreshold = options.streakThreshold ?? 3;
  const unstoppableThreshold = options.unstoppableThreshold ?? 5;
  const rivalrySwaps = options.rivalrySwaps ?? 3;

  // Flat typed-array / bitmask storage for seats 0..15 (zero Map/Set allocations).
  const streaks = new Int32Array(16);
  let lostLeadMask = 0;
  // Packed per unordered pair (a < b, index = (a << 4) | b):
  // 0 = unseen; otherwise (swaps << 6) | (announced ? 32 : 0) | 16 | (lastActor & 15).
  const pairState = new Int32Array(256);
  let dirty = false;
  let bestLapMs = Infinity;

  function reset(): void {
    if (dirty) {
      streaks.fill(0);
      lostLeadMask = 0;
      pairState.fill(0);
      dirty = false;
    }
    bestLapMs = Infinity;
  }

  function recordExchange(
    actor: number,
    opponent: number,
    actorName: string,
    opponentName: string,
    ctx: MomentPluginContext,
  ): boolean {
    const idx = actor < opponent ? (actor << 4) | opponent : (opponent << 4) | actor;
    const packed = pairState[idx]!;
    if (packed === 0) {
      pairState[idx] = 80 | actor; // (1 << 6) | 16 | actor
      return false;
    }
    let swaps = packed >>> 6;
    const announced = (packed & 32) !== 0;
    if ((packed & 15) !== actor) swaps++;
    if (!announced && swaps >= rivalrySwaps) {
      pairState[idx] = (swaps << 6) | 48 | actor;
      const text = `Rivalry heating up: ${actorName} vs ${opponentName}!`;
      ctx.banner(text, 'rivalry');
      ctx.clipMark(text, 'rivalry');
      ctx.sound('rivalry');
      return true;
    }
    pairState[idx] = (swaps << 6) | (announced ? 48 : 16) | actor;
    return false;
  }

  return {
    id,
    meta: STREAK_ANNOUNCER_META,
    onRoundStart() {
      reset();
    },
    onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext) {
      const kind = moment.kind;
      if (kind === 'match.completed') {
        reset();
        return;
      }

      // 1. Kill / KO streaks & combat rivalries.
      if (kind === 'kill' || kind === 'ko') {
        const on = moment.on;
        if (on !== null) {
          dirty = true;
          streaks[on] = 0;
        }
        const by = moment.by;
        const byLabel = moment.byLabel;
        if (by !== null && by !== on && byLabel) {
          dirty = true;
          const next = streaks[by]! + 1;
          streaks[by] = next;
          if (next === unstoppableThreshold) {
            const verb = kind === 'ko' ? 'KO' : 'tag';
            const text = `${byLabel} ${byLabel === 'You' ? 'are' : 'is'} UNSTOPPABLE (${next} ${verb}s in a row)!`;
            ctx.banner(text, 'streak');
            ctx.clipMark(text, 'streak');
            ctx.sound('streak');
            ctx.haptic('streak');
            return;
          }
          if (next === streakThreshold) {
            const verb = kind === 'ko' ? 'KO' : 'tag';
            const text = `${byLabel} ${byLabel === 'You' ? 'are' : 'is'} on a ${next}-${verb} rampage!`;
            ctx.banner(text, 'streak');
            ctx.clipMark(text, 'streak');
            ctx.sound('streak');
            ctx.haptic('streak');
            return;
          }
          if (on !== null && moment.onLabel) {
            recordExchange(by, on, byLabel, moment.onLabel, ctx);
          }
        }
        return;
      }

      // 2. Comeback lead & racing rivalries.
      if (kind === 'lead') {
        const by = moment.by;
        const on = moment.on;
        const byLabel = moment.byLabel;
        const onLabel = moment.onLabel;
        if (by === null || on === null || !byLabel || !onLabel || by === on) return;
        dirty = true;
        lostLeadMask |= 1 << on;
        const byBit = 1 << by;
        if ((lostLeadMask & byBit) !== 0) {
          lostLeadMask &= ~byBit;
          const verb = byLabel === 'You' ? 'reclaim' : 'reclaims';
          const text = `Comeback lead! ${byLabel} ${verb} 1st!`;
          ctx.banner(text, 'comeback');
          ctx.clipMark(text, 'comeback');
          ctx.sound('comeback');
          return;
        }
        recordExchange(by, on, byLabel, onLabel, ctx);
        return;
      }

      // 3. New fastest lap in the round (after a baseline lap has been set).
      if (kind === 'lap') {
        const by = moment.by;
        const byLabel = moment.byLabel;
        const ms = moment.n;
        if (by === null || !byLabel || ms === null || !isValidLapMs(ms)) return;
        if (bestLapMs === Infinity) {
          bestLapMs = ms;
          return;
        }
        if (ms < bestLapMs) {
          bestLapMs = ms;
          ctx.banner(`New fastest lap! ${byLabel} · ${formatLap(ms)}`, 'fastest-lap');
        }
      }
    },
    close() {
      reset();
    },
  };
}

export default createStreakAnnouncerPlugin;
