// Default moment-to-haptic bridge plugin for Long Couch SDK.
// Lets any game reader (N64, NES, or future systems) piggyback controller
// haptics onto confirmed gameplay moments—either via standard moment kinds
// or an explicit `haptic` hint carried on the moment's event payload.
// @ref LLP 0001#d2
// @ref LLP 0001#d5
// @ref LLP 0001#d8
import { validateExtensionMeta, type ExtensionMeta } from './manifest.mts';
import type { ConfirmedMoment, MomentPlugin, MomentPluginContext } from './moments.mts';

export type MomentHapticTarget = 'by' | 'on' | 'all';

export interface MomentHapticSpec {
  readonly kind: string;
  readonly target: MomentHapticTarget;
}

export type MomentHapticHint =
  | false
  | string
  | Readonly<{
      kind: string;
      target?: MomentHapticTarget | number;
    }>;

export interface MomentHapticsOptions {
  readonly id?: string;
  /** Additional or overriding moment-kind -> haptic spec mappings. */
  readonly map?: Readonly<Record<string, MomentHapticSpec | string | false>>;
  /** When false, only explicit `moment.event.haptic` hints trigger haptics. Default true. */
  readonly useDefaults?: boolean;
}

export const MOMENT_HAPTICS_META: ExtensionMeta = validateExtensionMeta(
  Object.freeze<ExtensionMeta>({
    id: 'moment-haptics',
    name: 'Moment Haptics',
    summary: 'Turns confirmed gameplay moments into controller rumble cues, including reader-supplied haptic hints.',
    type: 'moment-plugin',
    scope: Object.freeze({ kind: 'all' as const }),
    defaultEnabled: true,
    author: 'Long Couch',
    version: '1.0.0',
    tags: Object.freeze(['haptics', 'moments', 'controller']),
  }),
);

/** Default cross-game moment-kind to haptic preset mappings (N64, NES, sports, racing, shooters, fighters). */
export const DEFAULT_MOMENT_HAPTICS: Readonly<Record<string, MomentHapticSpec>> = Object.freeze({
  lead: Object.freeze({ kind: 'lead', target: 'by' }),
  finish: Object.freeze({ kind: 'win', target: 'by' }),
  kill: Object.freeze({ kind: 'hit', target: 'on' }),
  ko: Object.freeze({ kind: 'ko', target: 'on' }),
  pop: Object.freeze({ kind: 'hit', target: 'on' }),
  hit: Object.freeze({ kind: 'hit', target: 'on' }),
  ace: Object.freeze({ kind: 'win', target: 'by' }),
  eagle: Object.freeze({ kind: 'win', target: 'by' }),
  holeInOne: Object.freeze({ kind: 'achievement', target: 'by' }),
  tackle: Object.freeze({ kind: 'hit', target: 'on' }),
  sack: Object.freeze({ kind: 'ko', target: 'on' }),
  touchdown: Object.freeze({ kind: 'win', target: 'by' }),
  interception: Object.freeze({ kind: 'ko', target: 'on' }),
  fumble: Object.freeze({ kind: 'hit', target: 'on' }),
  kick: Object.freeze({ kind: 'tap', target: 'by' }),
  firstDown: Object.freeze({ kind: 'tap', target: 'by' }),
});

function isValidSeat(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 15;
}

function resolveTargetSeat(target: MomentHapticTarget | number, moment: ConfirmedMoment): number | null {
  if (typeof target === 'number') {
    return isValidSeat(target) ? target : null;
  }
  if (target === 'by') return moment.by;
  if (target === 'on') return moment.on;
  return null;
}

function parseExplicitHint(raw: unknown): MomentHapticSpec | { kind: string; seat: number | null } | false | null {
  if (raw === false) return false;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { kind: trimmed, target: 'on' } : null;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.kind !== 'string' || !obj.kind.trim()) return null;
    const kind = obj.kind.trim();
    const target = obj.target;
    if (target === 'by' || target === 'on' || target === 'all') {
      return { kind, target };
    }
    if (isValidSeat(target)) {
      return { kind, seat: target };
    }
    return { kind, target: 'all' };
  }
  return null;
}

export function createMomentHapticsPlugin(options: MomentHapticsOptions = {}): MomentPlugin {
  const id = options.id ?? MOMENT_HAPTICS_META.id;
  const meta: ExtensionMeta =
    id === MOMENT_HAPTICS_META.id
      ? MOMENT_HAPTICS_META
      : validateExtensionMeta(Object.freeze({ ...MOMENT_HAPTICS_META, id }));

  const table = new Map<string, MomentHapticSpec | false>();
  if (options.useDefaults !== false) {
    for (const [k, v] of Object.entries(DEFAULT_MOMENT_HAPTICS)) {
      table.set(k, v);
    }
  }
  if (options.map && typeof options.map === 'object') {
    for (const [k, v] of Object.entries(options.map)) {
      if (v === false) {
        table.set(k, false);
      } else if (typeof v === 'string' && v.trim()) {
        table.set(k, Object.freeze({ kind: v.trim(), target: 'all' }));
      } else if (v && typeof v === 'object' && typeof v.kind === 'string' && v.kind.trim()) {
        const target: MomentHapticTarget =
          v.target === 'by' || v.target === 'on' || v.target === 'all' ? v.target : 'all';
        table.set(k, Object.freeze({ kind: v.kind.trim(), target }));
      }
    }
  }

  return {
    id,
    meta,
    onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext): void {
      // @ref LLP 0001#d5 — never replay tactile cues during history catch-up.
      if (moment.delivery === 'history') return;

      const rawHint = (moment.event as Record<string, unknown>).haptic;
      if (rawHint !== undefined) {
        const parsed = parseExplicitHint(rawHint);
        if (parsed === false) return;
        if (parsed !== null) {
          if ('seat' in parsed) {
            ctx.haptic(parsed.kind, parsed.seat);
          } else {
            // For string hints (e.g. `{ kind: 'tackle', by: 1, on: 0, haptic: 'ko' }`),
            // prefer `on` if present, else `by`, else broadcast (`null`).
            const seat =
              typeof rawHint === 'string'
                ? (moment.on ?? moment.by ?? null)
                : resolveTargetSeat(parsed.target, moment);
            ctx.haptic(parsed.kind, seat);
          }
          return;
        }
      }

      const mapped = table.get(moment.kind);
      if (!mapped) return;
      ctx.haptic(mapped.kind, resolveTargetSeat(mapped.target, moment));
    },
  };
}

export default createMomentHapticsPlugin;
