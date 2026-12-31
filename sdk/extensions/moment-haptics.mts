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

const DEFAULT_HAPTIC_TABLE: ReadonlyMap<string, MomentHapticSpec | false> = new Map(
  Object.entries(DEFAULT_MOMENT_HAPTICS),
);

function isValidSeat(value: unknown): value is number {
  return typeof value === 'number' && (value | 0) === value && value >= 0 && value <= 15;
}

function resolveTargetSeat(target: MomentHapticTarget | number, moment: ConfirmedMoment): number | null {
  if (typeof target === 'number') {
    return isValidSeat(target) ? target : null;
  }
  if (target === 'by') return moment.by;
  if (target === 'on') return moment.on;
  return null;
}

export function createMomentHapticsPlugin(options: MomentHapticsOptions = {}): MomentPlugin {
  const id = options.id ?? MOMENT_HAPTICS_META.id;
  const meta: ExtensionMeta =
    id === MOMENT_HAPTICS_META.id
      ? MOMENT_HAPTICS_META
      : validateExtensionMeta(Object.freeze({ ...MOMENT_HAPTICS_META, id }));

  let table: ReadonlyMap<string, MomentHapticSpec | false>;
  if (options.useDefaults !== false && (!options.map || typeof options.map !== 'object')) {
    table = DEFAULT_HAPTIC_TABLE;
  } else {
    const custom = new Map<string, MomentHapticSpec | false>();
    if (options.useDefaults !== false) {
      for (const [k, v] of DEFAULT_HAPTIC_TABLE) custom.set(k, v);
    }
    if (options.map && typeof options.map === 'object') {
      for (const [k, v] of Object.entries(options.map)) {
        if (v === false) {
          custom.set(k, false);
        } else if (typeof v === 'string') {
          const trimmed = v.trim();
          if (trimmed) custom.set(k, Object.freeze({ kind: trimmed, target: 'all' }));
        } else if (v && typeof v === 'object' && typeof v.kind === 'string') {
          const trimmed = v.kind.trim();
          if (trimmed) {
            const target: MomentHapticTarget =
              v.target === 'by' || v.target === 'on' || v.target === 'all' ? v.target : 'all';
            custom.set(k, Object.freeze({ kind: trimmed, target }));
          }
        }
      }
    }
    table = custom;
  }

  return {
    id,
    meta,
    onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext): void {
      // @ref LLP 0001#d5 — never replay tactile cues during history catch-up.
      if (moment.delivery === 'history') return;

      const rawHint = (moment.event as Record<string, unknown>).haptic;
      if (rawHint !== undefined) {
        if (rawHint === false) return;
        if (typeof rawHint === 'string') {
          const trimmed = rawHint.trim();
          if (trimmed) {
            // For string hints (e.g. `{ kind: 'tackle', by: 1, on: 0, haptic: 'ko' }`),
            // prefer `on` if present, else `by`, else broadcast (`null`).
            ctx.haptic(trimmed, moment.on ?? moment.by ?? null);
            return;
          }
        } else if (rawHint && typeof rawHint === 'object') {
          const obj = rawHint as Record<string, unknown>;
          if (typeof obj.kind === 'string') {
            const trimmed = obj.kind.trim();
            if (trimmed) {
              const target = obj.target;
              const seat =
                target === 'by'
                  ? moment.by
                  : target === 'on'
                    ? moment.on
                    : isValidSeat(target)
                      ? target
                      : null;
              ctx.haptic(trimmed, seat);
              return;
            }
          }
        }
      }

      const mapped = table.get(moment.kind);
      if (!mapped) return;
      ctx.haptic(mapped.kind, resolveTargetSeat(mapped.target, moment));
    },
  };
}

export default createMomentHapticsPlugin;
