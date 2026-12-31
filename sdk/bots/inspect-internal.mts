// Shared internal runtime guards for getter-free property inspection.
// Not part of the public @longcouch/sdk/bots API surface.
// On Node.js (>=22.3), process.getBuiltinModule('util').types.isProxy proves an
// object is not a Proxy without statically importing any Node builtin (keeping browser bundles clean).
// Paired with Object.prototype.__lookupGetter__, own data properties can be verified
// without allocating PropertyDescriptor objects or ever invoking getters/traps.

import type { PadInput } from '../pad.ts';

export const PROTOCOL_VERSION = 1 as const;

export const NEUTRAL_PAD: Readonly<PadInput> = Object.freeze({
  buttons: 0,
  lx: 0,
  ly: 0,
  cx: 0,
  cy: 0,
});

// Bounded direct-mapped cache of immutable frozen PadInput objects.
// Pre-populated via Array.from (CreateDataProperty) so Array.prototype[idx] accessors can never intercept.
const PAD_CACHE_SIZE = 4096;
const PAD_CACHE_MASK = PAD_CACHE_SIZE - 1;
const padCache: (Readonly<PadInput> | undefined)[] = Array.from({ length: PAD_CACHE_SIZE });
const padTrusted = new Uint8Array(PAD_CACHE_SIZE);

// Module-private registry of immutable, already-frozen PadInput instances produced
// by freezeTrustedBotPad() (used by built-in in-process bot handlers like lane-pilot).
// Only pads whose fields pass unsigned-32-bit / signed-32-bit integer integrity checks
// are ever registered; callers still enforce per-seat ControlLimits.
export const TRUSTED_FROZEN_PADS = new WeakSet<Readonly<PadInput>>();
export let lastTrustedPad: Readonly<PadInput> | null = null;
export let lastTrustedBotReply: object | null = null;

export function setLastTrustedBotReply(reply: object): void {
  lastTrustedBotReply = reply;
}

function padHashIndex(b: number, x: number, y: number, cxn: number, cyn: number): number {
  let h = Math.imul(b ^ 0x9e3779b9, 2654435761);
  h = Math.imul(h ^ (x + 128), 2246822519);
  h = Math.imul(h ^ (y + 128), 3266489917);
  h = Math.imul(h ^ (cxn + 128), 668265263);
  h = Math.imul(h ^ (cyn + 128), 374761393);
  return ((h ^ (h >>> 15)) >>> 0) & PAD_CACHE_MASK;
}

function isIntegralPadValues(buttons: number, lx: number, ly: number, cx: number, cy: number): boolean {
  return (
    typeof buttons === 'number' &&
    typeof lx === 'number' &&
    typeof ly === 'number' &&
    typeof cx === 'number' &&
    typeof cy === 'number' &&
    (buttons >>> 0) === buttons &&
    (lx | 0) === lx &&
    (ly | 0) === ly &&
    (cx | 0) === cx &&
    (cy | 0) === cy
  );
}

export function freezeIntPadValues(
  buttons: number,
  lx: number,
  ly: number,
  cx: number,
  cy: number,
): Readonly<PadInput> {
  if (buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0) return NEUTRAL_PAD;
  const idx = padHashIndex(buttons, lx, ly, cx, cy);
  const cached = padCache[idx];
  if (
    cached !== undefined &&
    cached.buttons === buttons &&
    cached.lx === lx &&
    cached.ly === ly &&
    cached.cx === cx &&
    cached.cy === cy
  ) {
    return cached;
  }
  const frozen = Object.freeze({ buttons, lx, ly, cx, cy });
  padCache[idx] = frozen;
  padTrusted[idx] = 0;
  return frozen;
}

export function freezePadValues(
  buttons: number,
  lx: number,
  ly: number,
  cx: number,
  cy: number,
): Readonly<PadInput> {
  if (buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0) return NEUTRAL_PAD;
  const b = buttons === 0 ? 0 : buttons;
  const x = lx === 0 ? 0 : lx;
  const y = ly === 0 ? 0 : ly;
  const cxn = cx === 0 ? 0 : cx;
  const cyn = cy === 0 ? 0 : cy;
  if (!isIntegralPadValues(b, x, y, cxn, cyn)) {
    return Object.freeze({ buttons: b, lx: x, ly: y, cx: cxn, cy: cyn });
  }
  return freezeIntPadValues(b, x, y, cxn, cyn);
}

export function freezeTrustedBotPad(
  buttons: number,
  lx: number,
  ly: number,
  cx: number,
  cy: number,
): Readonly<PadInput> {
  if (buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0) return NEUTRAL_PAD;
  const b = buttons === 0 ? 0 : buttons;
  const x = lx === 0 ? 0 : lx;
  const y = ly === 0 ? 0 : ly;
  const cxn = cx === 0 ? 0 : cx;
  const cyn = cy === 0 ? 0 : cy;
  // Never register non-integral or non-finite pads (e.g., from fractional/NaN custom limits) as trusted:
  // they must flow through full validation and reject cleanly as neutral-invalid.
  if (!isIntegralPadValues(b, x, y, cxn, cyn)) {
    return Object.freeze({ buttons: b, lx: x, ly: y, cx: cxn, cy: cyn });
  }
  const idx = padHashIndex(b, x, y, cxn, cyn);
  const cached = padCache[idx];
  if (
    cached !== undefined &&
    cached.buttons === b &&
    cached.lx === x &&
    cached.ly === y &&
    cached.cx === cxn &&
    cached.cy === cyn
  ) {
    if (padTrusted[idx] === 0) {
      TRUSTED_FROZEN_PADS.add(cached);
      padTrusted[idx] = 1;
    }
    lastTrustedPad = cached;
    return cached;
  }
  const frozen = Object.freeze({ buttons: b, lx: x, ly: y, cx: cxn, cy: cyn });
  TRUSTED_FROZEN_PADS.add(frozen);
  padCache[idx] = frozen;
  padTrusted[idx] = 1;
  lastTrustedPad = frozen;
  return frozen;
}

export type IsProxyFn = (value: unknown) => boolean;
export type LookupAccessorFn = (this: object, prop: PropertyKey) => unknown;

const nodeUtil = (
  globalThis as { process?: { getBuiltinModule?: (id: string) => { types?: { isProxy?: IsProxyFn } } | undefined } }
).process?.getBuiltinModule?.('util');

export const isProxyFn: IsProxyFn | null =
  typeof nodeUtil?.types?.isProxy === 'function' ? nodeUtil.types.isProxy : null;

export const lookupGetterFn: LookupAccessorFn | null =
  typeof (Object.prototype as { __lookupGetter__?: unknown }).__lookupGetter__ === 'function'
    ? ((Object.prototype as { __lookupGetter__?: LookupAccessorFn }).__lookupGetter__ ?? null)
    : null;

export const CAN_FAST_INSPECT = isProxyFn !== null && lookupGetterFn !== null;
