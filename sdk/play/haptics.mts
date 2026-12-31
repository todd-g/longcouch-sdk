// Browser-safe Haptics Runtime, Semantic Preset Library, and N64 Rumble Pak Bridge.
// Zero module-load DOM/navigator access; works in both browsers and Node tests.
// @ref LLP 0001#d2 — host owns device support, consent, and presentation execution
// @ref LLP 0001#d8 — host chooses preset catalog/defaults and degrades cleanly when unavailable
// @ref LLP 0002#d2 — validate and bound pulse shapes, intensities, and seat routing

export const HAPTIC_MAX_PULSE_MS = 2000;
export const HAPTIC_DEFAULT_WATCHDOG_MS = 250;
export const HAPTIC_DEFAULT_PWM_WINDOW = 5;
export const HAPTIC_DEFAULT_RUMBLE_PULSE_MS = 120;

export interface HapticPulse {
  readonly durationMs: number;
  readonly strongMagnitude: number;
  readonly weakMagnitude: number;
  readonly delayMs?: number;
}

export type HapticPattern = readonly HapticPulse[];

export type HapticPresetName =
  | 'tap'
  | 'moment'
  | 'lead'
  | 'streak'
  | 'hit'
  | 'ko'
  | 'countdown'
  | 'win'
  | 'unlock'
  | 'achievement';

export type HapticPresetMap = Readonly<Record<string, HapticPattern>>;

export interface HapticCueRequest {
  readonly kind: string;
  readonly seat?: number | null;
  readonly frame?: number;
  readonly pluginId?: string;
}

export interface DualRumbleEffectParams {
  readonly startDelay: number;
  readonly duration: number;
  readonly weakMagnitude: number;
  readonly strongMagnitude: number;
}

export interface GamepadVibrationActuatorLike {
  readonly type?: string;
  readonly effects?: readonly string[];
  playEffect?(type: 'dual-rumble', params: DualRumbleEffectParams): Promise<unknown> | unknown;
  reset?(): Promise<unknown> | unknown;
}

export interface GamepadLike {
  readonly index?: number;
  readonly id?: string;
  readonly connected?: boolean;
  readonly vibrationActuator?: GamepadVibrationActuatorLike | null;
}

export type GamepadSeatResolution =
  | GamepadLike
  | number
  | readonly (GamepadLike | number | null | undefined)[]
  | null
  | undefined;

export type GamepadSeatResolver = (
  seat: number,
  gamepads: readonly GamepadLike[],
) => GamepadSeatResolution;

export type HapticTimerHandle = unknown;

export interface GamepadHapticsOptions {
  readonly getGamepads?: () =>
    | ArrayLike<GamepadLike | null | undefined>
    | Iterable<GamepadLike | null | undefined>
    | null
    | undefined;
  readonly now?: () => number;
  readonly setTimeout?: (fn: () => void, ms: number) => HapticTimerHandle;
  readonly clearTimeout?: (handle: HapticTimerHandle) => void;
  readonly vibrate?: ((pattern: number | number[]) => boolean | void) | null;
  readonly gamepadForSeat?: GamepadSeatResolver;
  readonly defaultSeats?: readonly number[];
  readonly presets?: HapticPresetMap;
  readonly enabled?: boolean;
  readonly intensity?: number;
  readonly maxPulseMs?: number;
}

export interface GamepadHapticsStats {
  readonly pulsesSent: number;
  readonly unsupportedCalls: number;
  readonly errors: number;
  readonly activeTimers: number;
  readonly lastPulseAtMs: number | null;
  readonly enabled: boolean;
  readonly intensity: number;
  readonly closed: boolean;
}

export interface GamepadHaptics {
  play(kind: string, seat?: number | null): boolean;
  playPattern(pattern: HapticPattern, seat?: number | null): boolean;
  playPulse(pulse: HapticPulse, seat?: number | null): boolean;
  handleRequest(req: HapticCueRequest): boolean;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  setIntensity(intensity: number): void;
  getIntensity(): number;
  stop(seat?: number | null): void;
  stopAll(): void;
  close(): void;
  isClosed(): boolean;
  stats(): GamepadHapticsStats;
}

export interface RumbleUpdateMeta {
  readonly isReplay?: boolean;
  readonly paused?: boolean;
  readonly nowMs?: number;
}

export interface RumblePakBridgeOptions {
  readonly haptics: GamepadHaptics;
  readonly seats?: readonly number[];
  readonly portToSeat?: (port: number) => number | null | undefined;
  readonly windowSize?: number;
  readonly watchdogMs?: number;
  readonly pulseDurationMs?: number;
  readonly now?: () => number;
  readonly setTimeout?: (fn: () => void, ms: number) => HapticTimerHandle;
  readonly clearTimeout?: (handle: HapticTimerHandle) => void;
}

export interface RumblePakBridgeStats {
  readonly pulsesSent: number;
  readonly suppressedReplays: number;
  readonly unsupportedCalls: number;
  readonly activeMask: number;
  readonly watchdogStops: number;
}

export interface RumblePakBridge {
  update(mask: number, meta?: RumbleUpdateMeta): void;
  reset(): void;
  close(): void;
  isClosed(): boolean;
  stats(): RumblePakBridgeStats;
}

function freezePulse(pulse: HapticPulse): HapticPulse {
  return pulse.delayMs === undefined
    ? Object.freeze({
        durationMs: pulse.durationMs,
        strongMagnitude: pulse.strongMagnitude,
        weakMagnitude: pulse.weakMagnitude,
      })
    : Object.freeze({
        durationMs: pulse.durationMs,
        strongMagnitude: pulse.strongMagnitude,
        weakMagnitude: pulse.weakMagnitude,
        delayMs: pulse.delayMs,
      });
}

function freezePattern(pulses: readonly HapticPulse[]): HapticPattern {
  return Object.freeze(pulses.map(freezePulse));
}

export const HAPTIC_PRESETS: Readonly<Record<HapticPresetName, HapticPattern>> = Object.freeze({
  tap: freezePattern([{ durationMs: 35, strongMagnitude: 0.15, weakMagnitude: 0.45 }]),
  moment: freezePattern([{ durationMs: 90, strongMagnitude: 0.45, weakMagnitude: 0.55 }]),
  lead: freezePattern([
    { durationMs: 55, strongMagnitude: 0.35, weakMagnitude: 0.55 },
    { delayMs: 45, durationMs: 110, strongMagnitude: 0.7, weakMagnitude: 0.85 },
  ]),
  streak: freezePattern([
    { durationMs: 45, strongMagnitude: 0.3, weakMagnitude: 0.5 },
    { delayMs: 35, durationMs: 55, strongMagnitude: 0.5, weakMagnitude: 0.7 },
    { delayMs: 35, durationMs: 95, strongMagnitude: 0.75, weakMagnitude: 0.9 },
  ]),
  hit: freezePattern([{ durationMs: 85, strongMagnitude: 0.75, weakMagnitude: 0.65 }]),
  ko: freezePattern([
    { durationMs: 160, strongMagnitude: 1.0, weakMagnitude: 0.85 },
    { delayMs: 60, durationMs: 120, strongMagnitude: 0.55, weakMagnitude: 0.4 },
  ]),
  countdown: freezePattern([{ durationMs: 45, strongMagnitude: 0.25, weakMagnitude: 0.5 }]),
  win: freezePattern([
    { durationMs: 65, strongMagnitude: 0.45, weakMagnitude: 0.65 },
    { delayMs: 50, durationMs: 65, strongMagnitude: 0.55, weakMagnitude: 0.75 },
    { delayMs: 55, durationMs: 220, strongMagnitude: 0.9, weakMagnitude: 1.0 },
  ]),
  unlock: freezePattern([
    { durationMs: 50, strongMagnitude: 0.2, weakMagnitude: 0.5 },
    { delayMs: 55, durationMs: 90, strongMagnitude: 0.45, weakMagnitude: 0.75 },
  ]),
  achievement: freezePattern([
    { durationMs: 55, strongMagnitude: 0.3, weakMagnitude: 0.6 },
    { delayMs: 45, durationMs: 55, strongMagnitude: 0.45, weakMagnitude: 0.75 },
    { delayMs: 55, durationMs: 160, strongMagnitude: 0.75, weakMagnitude: 0.95 },
  ]),
});

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function isValidSeat(seat: unknown): seat is number {
  return typeof seat === 'number' && ((seat | 0) === seat ? seat >= 0 : Number.isSafeInteger(seat) && seat >= 0);
}

function clampMaxPulseMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return HAPTIC_MAX_PULSE_MS;
  if (value <= 0) return 1;
  return Math.min(HAPTIC_MAX_PULSE_MS, Math.round(value));
}

function sanitizePulse(raw: unknown, maxPulseMs: number): HapticPulse | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const durationMs = candidate.durationMs;
  const strongMagnitude = candidate.strongMagnitude;
  const weakMagnitude = candidate.weakMagnitude;
  const delayMs = candidate.delayMs;

  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  if (typeof strongMagnitude !== 'number' || !Number.isFinite(strongMagnitude)) return null;
  if (typeof weakMagnitude !== 'number' || !Number.isFinite(weakMagnitude)) return null;
  if (delayMs !== undefined && (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0)) {
    return null;
  }

  const clampedDuration = Math.min(maxPulseMs, Math.max(1, Math.round(durationMs)));
  const clampedStrong = round4(clamp01(strongMagnitude));
  const clampedWeak = round4(clamp01(weakMagnitude));
  if (delayMs === undefined) {
    return Object.freeze({
      durationMs: clampedDuration,
      strongMagnitude: clampedStrong,
      weakMagnitude: clampedWeak,
    });
  }
  const clampedDelay = Math.min(maxPulseMs, Math.round(delayMs));
  return Object.freeze({
    durationMs: clampedDuration,
    strongMagnitude: clampedStrong,
    weakMagnitude: clampedWeak,
    delayMs: clampedDelay,
  });
}

function sanitizePattern(raw: unknown, maxPulseMs: number): HapticPattern | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const pulses: HapticPulse[] = [];
  for (let i = 0; i < raw.length; i++) {
    const clean = sanitizePulse(raw[i], maxPulseMs);
    if (clean) pulses.push(clean);
  }
  return pulses.length > 0 ? Object.freeze(pulses) : null;
}

function buildPresetCatalog(
  overrides: HapticPresetMap | undefined,
  maxPulseMs: number,
): ReadonlyMap<string, HapticPattern> {
  const catalog = new Map<string, HapticPattern>();
  for (const [key, pattern] of Object.entries(HAPTIC_PRESETS)) {
    const clean = sanitizePattern(pattern, maxPulseMs);
    if (clean) catalog.set(key, clean);
  }
  if (overrides && typeof overrides === 'object') {
    for (const [key, rawPattern] of Object.entries(overrides)) {
      const normalizedKey = key.trim();
      if (!normalizedKey) continue;
      const clean = sanitizePattern(rawPattern, maxPulseMs);
      if (clean) {
        catalog.set(normalizedKey, clean);
        const lower = normalizedKey.toLowerCase();
        if (lower !== normalizedKey && !(lower in overrides)) {
          catalog.set(lower, clean);
        }
      }
    }
  }
  return catalog;
}

const DEFAULT_PRESET_CATALOG: ReadonlyMap<string, HapticPattern> = buildPresetCatalog(
  undefined,
  HAPTIC_MAX_PULSE_MS,
);

export function resolveHapticPattern(
  kind: unknown,
  overrides?: HapticPresetMap,
  maxPulseMs = HAPTIC_MAX_PULSE_MS,
): HapticPattern {
  const boundedMax = clampMaxPulseMs(maxPulseMs);
  if (overrides === undefined && boundedMax === HAPTIC_MAX_PULSE_MS) {
    return lookupCatalogPattern(DEFAULT_PRESET_CATALOG, kind);
  }
  const catalog = buildPresetCatalog(overrides, boundedMax);
  return lookupCatalogPattern(catalog, kind);
}

function lookupCatalogPattern(
  catalog: ReadonlyMap<string, HapticPattern>,
  kind: unknown,
): HapticPattern {
  if (typeof kind === 'string') {
    const trimmed = kind.trim();
    if (trimmed) {
      const exact = catalog.get(trimmed);
      if (exact) return exact;
      const lower = catalog.get(trimmed.toLowerCase());
      if (lower) return lower;
    }
  }
  return catalog.get('moment') ?? HAPTIC_PRESETS.moment;
}

export function isDualRumbleSupported(gamepad: GamepadLike | null | undefined): boolean {
  if (!gamepad || typeof gamepad !== 'object') return false;
  if (gamepad.connected === false) return false;
  const actuator = gamepad.vibrationActuator;
  if (!actuator || typeof actuator !== 'object' || typeof actuator.playEffect !== 'function') {
    return false;
  }
  if (actuator.effects !== undefined && actuator.effects !== null) {
    if (!Array.isArray(actuator.effects)) return false;
    return actuator.effects.includes('dual-rumble');
  }
  if (actuator.type !== undefined && actuator.type !== 'dual-rumble') {
    return false;
  }
  return true;
}

function defaultGetGamepads(): readonly (GamepadLike | null | undefined)[] {
  try {
    const nav = (globalThis as { navigator?: { getGamepads?: () => ArrayLike<GamepadLike | null | undefined> | null } })
      .navigator;
    if (!nav || typeof nav.getGamepads !== 'function') return [];
    const raw = nav.getGamepads();
    if (!raw) return [];
    const out: Array<GamepadLike | null | undefined> = [];
    for (let i = 0; i < raw.length; i++) out.push(raw[i]);
    return out;
  } catch {
    return [];
  }
}

function readGamepads(
  getGamepads: NonNullable<GamepadHapticsOptions['getGamepads']>,
): readonly (GamepadLike | null | undefined)[] {
  try {
    const raw = getGamepads();
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (typeof (raw as ArrayLike<unknown>).length === 'number') {
      const arr = raw as ArrayLike<GamepadLike | null | undefined>;
      const out: Array<GamepadLike | null | undefined> = new Array(arr.length);
      for (let i = 0; i < arr.length; i++) out[i] = arr[i];
      return out;
    }
    if (typeof (raw as Iterable<unknown>)[Symbol.iterator] === 'function') {
      return Array.from(raw as Iterable<GamepadLike | null | undefined>);
    }
    return [];
  } catch {
    return [];
  }
}

function swallowPromise(result: unknown, onError: () => void): void {
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    void (result as PromiseLike<unknown>).then(undefined, () => {
      onError();
    });
  }
}

function defaultSetTimeout(fn: () => void, ms: number): HapticTimerHandle {
  return globalThis.setTimeout(fn, ms);
}

function defaultClearTimeout(handle: HapticTimerHandle): void {
  globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
}

interface SeatScheduleState {
  generation: number;
  readonly timers: Set<HapticTimerHandle>;
  readonly actuators: Set<GamepadVibrationActuatorLike>;
}

export function createGamepadHaptics(options: GamepadHapticsOptions = {}): GamepadHaptics {
  const getGamepads = options.getGamepads ?? defaultGetGamepads;
  const nowFn = options.now ?? (() => Date.now());
  const setTimer = options.setTimeout ?? defaultSetTimeout;
  const clearTimer = options.clearTimeout ?? defaultClearTimeout;
  const vibrateFallback = typeof options.vibrate === 'function' ? options.vibrate : null;
  const gamepadForSeat = typeof options.gamepadForSeat === 'function' ? options.gamepadForSeat : null;
  const maxPulseMs = clampMaxPulseMs(options.maxPulseMs);
  const catalog =
    options.presets === undefined && maxPulseMs === HAPTIC_MAX_PULSE_MS
      ? DEFAULT_PRESET_CATALOG
      : buildPresetCatalog(options.presets, maxPulseMs);

  let explicitDefaultSeats: readonly number[] | null = null;
  if (options.defaultSeats !== undefined) {
    const seen = new Set<number>();
    const clean: number[] = [];
    for (const seat of options.defaultSeats) {
      if (isValidSeat(seat) && !seen.has(seat)) {
        seen.add(seat);
        clean.push(seat);
      }
    }
    explicitDefaultSeats = Object.freeze(clean);
  }

  let enabled = options.enabled !== undefined ? Boolean(options.enabled) : true;
  let intensity =
    typeof options.intensity === 'number' && Number.isFinite(options.intensity)
      ? clamp01(options.intensity)
      : 1;
  let closed = false;
  let pulsesSent = 0;
  let unsupportedCalls = 0;
  let errors = 0;
  let lastPulseAtMs: number | null = null;
  const vibrateSeats = new Set<number>();

  const seatStates = new Map<number, SeatScheduleState>();

  function getSeatState(seat: number): SeatScheduleState {
    let state = seatStates.get(seat);
    if (!state) {
      state = { generation: 0, timers: new Set(), actuators: new Set() };
      seatStates.set(seat, state);
    }
    return state;
  }

  function countActiveTimers(): number {
    let total = 0;
    for (const state of seatStates.values()) total += state.timers.size;
    return total;
  }

  function cancelSeatTimers(seat: number): void {
    const state = seatStates.get(seat);
    if (!state) return;
    state.generation++;
    if (state.timers.size === 0) return;
    for (const handle of state.timers) {
      try {
        clearTimer(handle);
      } catch {}
    }
    state.timers.clear();
  }

  function lookupPadByIndex(
    rawPads: readonly (GamepadLike | null | undefined)[],
    index: number,
  ): GamepadLike | null {
    const direct = rawPads[index];
    if (direct && direct.connected !== false && direct.index === index) {
      return direct;
    }
    for (let i = 0; i < rawPads.length; i++) {
      const pad = rawPads[i];
      if (pad && pad.connected !== false && pad.index === index) return pad;
    }
    if (direct && direct.connected !== false && direct.index === undefined) {
      return direct;
    }
    return null;
  }

  function resolvePadsForSeat(
    seat: number,
    rawPads: readonly (GamepadLike | null | undefined)[],
  ): readonly GamepadLike[] {
    if (!gamepadForSeat) {
      const byIndex = lookupPadByIndex(rawPads, seat);
      return byIndex ? [byIndex] : [];
    }

    const connectedPads: GamepadLike[] = [];
    for (let i = 0; i < rawPads.length; i++) {
      const pad = rawPads[i];
      if (pad && pad.connected !== false) connectedPads.push(pad);
    }

    let resolved: GamepadSeatResolution;
    try {
      resolved = gamepadForSeat(seat, connectedPads);
    } catch {
      errors++;
      return [];
    }
    const items = Array.isArray(resolved) ? resolved : [resolved];
    const matched: GamepadLike[] = [];
    const seen = items.length > 1 ? new Set<GamepadLike>() : null;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      let pad: GamepadLike | null = null;
      if (typeof item === 'number' && ((item | 0) === item ? item >= 0 : Number.isSafeInteger(item) && item >= 0)) {
        pad = lookupPadByIndex(rawPads, item);
      } else if (item && typeof item === 'object' && item.connected !== false) {
        pad = item as GamepadLike;
      }
      if (pad && (!seen || !seen.has(pad))) {
        if (seen) seen.add(pad);
        matched.push(pad);
      }
    }
    return matched;
  }

  function resolveTargetSeats(
    seat: number | null | undefined,
    rawPads: readonly (GamepadLike | null | undefined)[],
  ): readonly number[] | null {
    if (seat === undefined || seat === null) {
      if (explicitDefaultSeats !== null) return explicitDefaultSeats;
      if (gamepadForSeat) return [0];
      const seats: number[] = [];
      const seen = new Set<number>();
      for (let i = 0; i < rawPads.length; i++) {
        const pad = rawPads[i];
        if (!pad || pad.connected === false) continue;
        const idx = isValidSeat(pad.index) ? pad.index : i;
        if (!seen.has(idx)) {
          seen.add(idx);
          seats.push(idx);
        }
      }
      return seats.length > 0 ? seats : [0];
    }
    if (!isValidSeat(seat)) return null;
    return [seat];
  }

  function stopActuator(actuator: GamepadVibrationActuatorLike): void {
    try {
      if (typeof actuator.reset === 'function') {
        swallowPromise(actuator.reset(), () => {
          errors++;
        });
        return;
      }
      if (typeof actuator.playEffect === 'function') {
        if (actuator.effects !== undefined && actuator.effects !== null) {
          if (!Array.isArray(actuator.effects) || !actuator.effects.includes('dual-rumble')) return;
        } else if (actuator.type !== undefined && actuator.type !== 'dual-rumble') {
          return;
        }
        swallowPromise(
          actuator.playEffect('dual-rumble', {
            startDelay: 0,
            duration: 0,
            strongMagnitude: 0,
            weakMagnitude: 0,
          }),
          () => {
            errors++;
          },
        );
      }
    } catch {
      errors++;
    }
  }

  function recordPulseTimestamp(): void {
    try {
      const ts = nowFn();
      if (typeof ts === 'number' && Number.isFinite(ts)) lastPulseAtMs = ts;
    } catch {}
  }

  interface DispatchDedup {
    readonly actuators: Map<GamepadVibrationActuatorLike, boolean>;
    vibratedAttempted: boolean;
    vibratedOk: boolean;
  }

  function dispatchSinglePadPulse(
    seat: number,
    pad: GamepadLike | null,
    durationMs: number,
    scaledStrong: number,
    scaledWeak: number,
    dedup?: DispatchDedup | null,
  ): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    if (pad !== null) {
      if (isDualRumbleSupported(pad)) {
        const actuator = pad.vibrationActuator!;
        if (dedup && dedup.actuators.has(actuator)) {
          return dedup.actuators.get(actuator)!;
        }
        if (dedup) dedup.actuators.set(actuator, false);
        const state = getSeatState(seat);
        state.actuators.add(actuator);
        try {
          const result = actuator.playEffect!('dual-rumble', {
            startDelay: 0,
            duration: durationMs,
            weakMagnitude: scaledWeak,
            strongMagnitude: scaledStrong,
          });
          if (dedup) dedup.actuators.set(actuator, true);
          swallowPromise(result, () => {
            errors++;
          });
          pulsesSent++;
          recordPulseTimestamp();
          return true;
        } catch {
          errors++;
          if (!vibrateFallback || closed || !enabled || intensity <= 0) return false;
        }
      } else {
        unsupportedCalls++;
        if (!vibrateFallback) return false;
      }
    } else if (!vibrateFallback) {
      unsupportedCalls++;
      return false;
    }

    if (dedup && dedup.vibratedAttempted) return dedup.vibratedOk;
    if (dedup) dedup.vibratedAttempted = true;
    try {
      vibrateFallback(durationMs);
      if (dedup) dedup.vibratedOk = true;
      vibrateSeats.add(seat);
      pulsesSent++;
      recordPulseTimestamp();
      return true;
    } catch {
      errors++;
      return false;
    }
  }

  function dispatchPulseToSeat(
    seat: number,
    pulse: HapticPulse,
    dispatchedActuators?: DispatchDedup | null,
    cachedRawPads?: readonly (GamepadLike | null | undefined)[],
    cachedPads?: readonly GamepadLike[],
  ): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    const scaledStrong = intensity === 1 ? pulse.strongMagnitude : round4(clamp01(pulse.strongMagnitude * intensity));
    const scaledWeak = intensity === 1 ? pulse.weakMagnitude : round4(clamp01(pulse.weakMagnitude * intensity));
    if (scaledStrong <= 0 && scaledWeak <= 0) return false;

    if (cachedPads === undefined && !gamepadForSeat) {
      const rawPads = cachedRawPads ?? readGamepads(getGamepads);
      const pad = lookupPadByIndex(rawPads, seat);
      return dispatchSinglePadPulse(seat, pad, pulse.durationMs, scaledStrong, scaledWeak, dispatchedActuators);
    }

    const pads = cachedPads ?? resolvePadsForSeat(seat, cachedRawPads ?? readGamepads(getGamepads));
    const state = getSeatState(seat);
    let sent = false;
    let sawUnsupportedPad = false;
    const dedup =
      dispatchedActuators ??
      (pads.length > 1
        ? { actuators: new Map<GamepadVibrationActuatorLike, boolean>(), vibratedAttempted: false, vibratedOk: false }
        : null);

    for (let i = 0; i < pads.length; i++) {
      if (closed || !enabled || intensity <= 0) return sent;
      const pad = pads[i]!;
      if (!isDualRumbleSupported(pad)) {
        sawUnsupportedPad = true;
        unsupportedCalls++;
        continue;
      }
      const actuator = pad.vibrationActuator!;
      if (dedup && dedup.actuators.has(actuator)) {
        if (dedup.actuators.get(actuator)) sent = true;
        continue;
      }
      if (dedup) dedup.actuators.set(actuator, false);
      state.actuators.add(actuator);
      try {
        const params: DualRumbleEffectParams = {
          startDelay: 0,
          duration: pulse.durationMs,
          weakMagnitude: scaledWeak,
          strongMagnitude: scaledStrong,
        };
        const result = actuator.playEffect!('dual-rumble', params);
        if (dedup) dedup.actuators.set(actuator, true);
        swallowPromise(result, () => {
          errors++;
        });
        pulsesSent++;
        recordPulseTimestamp();
        sent = true;
      } catch {
        errors++;
      }
    }

    if (!sent) {
      if (closed || !enabled || intensity <= 0) return false;
      if (vibrateFallback) {
        if (dedup && dedup.vibratedAttempted) return dedup.vibratedOk;
        if (dedup) dedup.vibratedAttempted = true;
        try {
          vibrateFallback(pulse.durationMs);
          if (dedup) dedup.vibratedOk = true;
          vibrateSeats.add(seat);
          pulsesSent++;
          recordPulseTimestamp();
          return true;
        } catch {
          errors++;
          return false;
        }
      }
      if (!sawUnsupportedPad && pads.length === 0) {
        unsupportedCalls++;
      }
    }

    return sent;
  }

  function schedulePatternOnSeat(
    seat: number,
    pattern: HapticPattern,
    rawPads: readonly (GamepadLike | null | undefined)[],
    dispatchedActuators: DispatchDedup | null,
  ): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    cancelSeatTimers(seat);

    // Fast path for single immediate pulse (e.g. tap, hit, moment, countdown, RumblePakBridge 60Hz ticks).
    if (pattern.length === 1) {
      const p0 = pattern[0]!;
      const delay0 = p0.delayMs ?? 0;
      if (delay0 === 0) {
        const scaledStrong = intensity === 1 ? p0.strongMagnitude : round4(clamp01(p0.strongMagnitude * intensity));
        const scaledWeak = intensity === 1 ? p0.weakMagnitude : round4(clamp01(p0.weakMagnitude * intensity));
        if (scaledStrong <= 0 && scaledWeak <= 0) return false;
        if (!gamepadForSeat) {
          const pad = lookupPadByIndex(rawPads, seat);
          return dispatchSinglePadPulse(seat, pad, p0.durationMs, scaledStrong, scaledWeak, dispatchedActuators);
        }
        return dispatchPulseToSeat(seat, p0, dispatchedActuators, rawPads);
      }
    }

    // Ensure at least one pulse produces non-zero scaled magnitude before checking device support.
    let hasAudiblePulse = false;
    for (let i = 0; i < pattern.length; i++) {
      const p = pattern[i]!;
      const s = intensity === 1 ? p.strongMagnitude : round4(clamp01(p.strongMagnitude * intensity));
      const w = intensity === 1 ? p.weakMagnitude : round4(clamp01(p.weakMagnitude * intensity));
      if (s > 0 || w > 0) {
        hasAudiblePulse = true;
        break;
      }
    }
    if (!hasAudiblePulse) return false;

    const pads = resolvePadsForSeat(seat, rawPads);
    let supportedCount = 0;
    for (let i = 0; i < pads.length; i++) {
      if (isDualRumbleSupported(pads[i])) supportedCount++;
    }
    if (supportedCount === 0 && !vibrateFallback) {
      unsupportedCalls += Math.max(1, pads.length);
      return false;
    }

    const state = getSeatState(seat);
    const generation = state.generation;

    let cursorMs = 0;
    let anyDispatchedOrScheduled = false;

    for (let i = 0; i < pattern.length; i++) {
      if (closed || !enabled || intensity <= 0) break;
      const pulse = pattern[i]!;
      const delayMs = pulse.delayMs ?? 0;
      const startOffsetMs = cursorMs + delayMs;
      cursorMs = startOffsetMs + pulse.durationMs;

      if (startOffsetMs === 0) {
        if (dispatchPulseToSeat(seat, pulse, dispatchedActuators, rawPads, pads)) {
          anyDispatchedOrScheduled = true;
        }
      } else {
        const scaledStrong = intensity === 1 ? pulse.strongMagnitude : round4(clamp01(pulse.strongMagnitude * intensity));
        const scaledWeak = intensity === 1 ? pulse.weakMagnitude : round4(clamp01(pulse.weakMagnitude * intensity));
        if (scaledStrong <= 0 && scaledWeak <= 0) continue;

        let handle: HapticTimerHandle;
        const onFire = () => {
          state.timers.delete(handle);
          if (closed || !enabled || state.generation !== generation) return;
          dispatchPulseToSeat(seat, pulse);
        };
        handle = setTimer(onFire, startOffsetMs);
        state.timers.add(handle);
        anyDispatchedOrScheduled = true;
      }
    }

    return anyDispatchedOrScheduled;
  }

  function stopSeat(seat: number, rawPads: readonly (GamepadLike | null | undefined)[]): void {
    cancelSeatTimers(seat);
    const stopped = new Set<GamepadVibrationActuatorLike>();
    const state = seatStates.get(seat);
    if (state) {
      for (const actuator of state.actuators) {
        if (!stopped.has(actuator)) {
          stopped.add(actuator);
          stopActuator(actuator);
        }
      }
      state.actuators.clear();
    }
    const pads = resolvePadsForSeat(seat, rawPads);
    for (let i = 0; i < pads.length; i++) {
      const actuator = pads[i]?.vibrationActuator;
      if (actuator && !stopped.has(actuator)) {
        stopped.add(actuator);
        stopActuator(actuator);
      }
    }
  }

  function playCleanPattern(clean: HapticPattern, seat?: number | null): boolean {
    if (seat !== undefined && seat !== null) {
      if (!isValidSeat(seat)) return false;
      const rawPads = readGamepads(getGamepads);
      return schedulePatternOnSeat(seat, clean, rawPads, null);
    }

    const rawPads = readGamepads(getGamepads);
    const seats = resolveTargetSeats(seat, rawPads);
    if (!seats || seats.length === 0) return false;
    if (seats.length === 1) {
      return schedulePatternOnSeat(seats[0]!, clean, rawPads, null);
    }

    const dispatchedActuators: DispatchDedup = {
      actuators: new Map<GamepadVibrationActuatorLike, boolean>(),
      vibratedAttempted: false,
      vibratedOk: false,
    };
    let any = false;
    for (let i = 0; i < seats.length; i++) {
      if (schedulePatternOnSeat(seats[i]!, clean, rawPads, dispatchedActuators)) {
        any = true;
      }
    }
    return any;
  }

  function playPattern(pattern: HapticPattern, seat?: number | null): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    const clean = sanitizePattern(pattern, maxPulseMs);
    if (!clean) return false;
    return playCleanPattern(clean, seat);
  }

  function playPulse(pulse: HapticPulse, seat?: number | null): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    if (!pulse || typeof pulse !== 'object') return false;
    const rawDuration = pulse.durationMs;
    const rawStrong = pulse.strongMagnitude;
    const rawWeak = pulse.weakMagnitude;
    const rawDelay = pulse.delayMs;
    if (typeof rawDuration !== 'number' || !Number.isFinite(rawDuration) || rawDuration <= 0) return false;
    if (typeof rawStrong !== 'number' || !Number.isFinite(rawStrong)) return false;
    if (typeof rawWeak !== 'number' || !Number.isFinite(rawWeak)) return false;
    if (rawDelay !== undefined && (typeof rawDelay !== 'number' || !Number.isFinite(rawDelay) || rawDelay < 0)) {
      return false;
    }

    const durationMs = Math.min(maxPulseMs, Math.max(1, Math.round(rawDuration)));
    const clampedStrong = round4(clamp01(rawStrong));
    const clampedWeak = round4(clamp01(rawWeak));

    // Zero-allocation fast path for immediate single-seat pulses (e.g. 60Hz RumblePakBridge ticks).
    if (rawDelay === undefined || rawDelay === 0) {
      if (seat !== undefined && seat !== null) {
        if (!isValidSeat(seat)) return false;
        cancelSeatTimers(seat);
        const scaledStrong = intensity === 1 ? clampedStrong : round4(clamp01(clampedStrong * intensity));
        const scaledWeak = intensity === 1 ? clampedWeak : round4(clamp01(clampedWeak * intensity));
        if (scaledStrong <= 0 && scaledWeak <= 0) return false;
        const rawPads = readGamepads(getGamepads);
        if (!gamepadForSeat) {
          const pad = lookupPadByIndex(rawPads, seat);
          return dispatchSinglePadPulse(seat, pad, durationMs, scaledStrong, scaledWeak, null);
        }
        return dispatchPulseToSeat(
          seat,
          { durationMs, strongMagnitude: clampedStrong, weakMagnitude: clampedWeak },
          null,
          rawPads,
        );
      }
      return playCleanPattern([{ durationMs, strongMagnitude: clampedStrong, weakMagnitude: clampedWeak }], seat);
    }

    const clampedDelay = Math.min(maxPulseMs, Math.round(rawDelay));
    return playCleanPattern(
      [{ durationMs, strongMagnitude: clampedStrong, weakMagnitude: clampedWeak, delayMs: clampedDelay }],
      seat,
    );
  }

  function play(kind: string, seat?: number | null): boolean {
    if (closed || !enabled || intensity <= 0) return false;
    const pattern = lookupCatalogPattern(catalog, kind);
    return playCleanPattern(pattern, seat);
  }

  function handleRequest(req: HapticCueRequest): boolean {
    if (!req || typeof req !== 'object') return false;
    return play(req.kind, req.seat);
  }

  function stop(seat?: number | null): void {
    const rawPads = readGamepads(getGamepads);
    const seats = resolveTargetSeats(seat, rawPads);
    if (!seats) return;
    let clearVibrate = false;
    for (let i = 0; i < seats.length; i++) {
      const s = seats[i]!;
      stopSeat(s, rawPads);
      if (vibrateSeats.delete(s)) clearVibrate = true;
    }
    if (vibrateFallback && (clearVibrate || ((seat === undefined || seat === null) && vibrateSeats.size > 0))) {
      if (seat === undefined || seat === null) vibrateSeats.clear();
      try {
        vibrateFallback(0);
      } catch {
        errors++;
      }
    }
  }

  function stopAll(): void {
    const rawPads = readGamepads(getGamepads);
    const stopped = new Set<GamepadVibrationActuatorLike>();

    for (const [seat, state] of seatStates.entries()) {
      cancelSeatTimers(seat);
      for (const actuator of state.actuators) {
        if (!stopped.has(actuator)) {
          stopped.add(actuator);
          stopActuator(actuator);
        }
      }
      state.actuators.clear();
    }

    for (let i = 0; i < rawPads.length; i++) {
      const pad = rawPads[i];
      if (!pad || pad.connected === false) continue;
      const actuator = pad.vibrationActuator;
      if (actuator && !stopped.has(actuator)) {
        stopped.add(actuator);
        stopActuator(actuator);
      }
    }

    if (vibrateFallback && vibrateSeats.size > 0) {
      vibrateSeats.clear();
      try {
        vibrateFallback(0);
      } catch {
        errors++;
      }
    }
  }

  function setEnabled(next: boolean): void {
    const normalized = Boolean(next);
    if (enabled === normalized) return;
    enabled = normalized;
    if (!enabled) stopAll();
  }

  function setIntensity(next: number): void {
    if (typeof next !== 'number' || !Number.isFinite(next)) return;
    intensity = clamp01(next);
    if (intensity === 0) stopAll();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    stopAll();
    seatStates.clear();
  }

  return {
    play,
    playPattern,
    playPulse,
    handleRequest,
    setEnabled,
    isEnabled: () => enabled,
    setIntensity,
    getIntensity: () => intensity,
    stop,
    stopAll,
    close,
    isClosed: () => closed,
    stats: () => ({
      pulsesSent,
      unsupportedCalls,
      errors,
      activeTimers: countActiveTimers(),
      lastPulseAtMs,
      enabled,
      intensity,
      closed,
    }),
  };
}

interface PortWindowState {
  readonly port: number;
  readonly seat: number;
  readonly samples: Uint8Array;
  cursor: number;
  sum: number;
  active: boolean;
}

export function createRumblePakBridge(options: RumblePakBridgeOptions): RumblePakBridge {
  const { haptics } = options;
  const portToSeat = typeof options.portToSeat === 'function' ? options.portToSeat : (port: number) => port;
  const nowFn = options.now ?? (() => Date.now());
  const setTimer = options.setTimeout ?? defaultSetTimeout;
  const clearTimer = options.clearTimeout ?? defaultClearTimeout;

  const rawWindow =
    typeof options.windowSize === 'number' && Number.isFinite(options.windowSize)
      ? Math.round(options.windowSize)
      : HAPTIC_DEFAULT_PWM_WINDOW;
  const windowSize = Math.min(16, Math.max(1, rawWindow));

  const rawWatchdog =
    typeof options.watchdogMs === 'number' && Number.isFinite(options.watchdogMs)
      ? Math.round(options.watchdogMs)
      : HAPTIC_DEFAULT_WATCHDOG_MS;
  const watchdogMs = Math.min(5000, Math.max(16, rawWatchdog));

  const rawPulseMs =
    typeof options.pulseDurationMs === 'number' && Number.isFinite(options.pulseDurationMs)
      ? Math.round(options.pulseDurationMs)
      : Math.min(watchdogMs, HAPTIC_DEFAULT_RUMBLE_PULSE_MS);
  const pulseDurationMs = Math.min(HAPTIC_MAX_PULSE_MS, Math.max(16, rawPulseMs));

  // Precompute bounded PWM pulse objects for each possible window sum (1..windowSize).
  const dutyPulses: (HapticPulse | null)[] = new Array(windowSize + 1);
  dutyPulses[0] = null;
  for (let s = 1; s <= windowSize; s++) {
    const duty = s / windowSize;
    dutyPulses[s] = Object.freeze({
      durationMs: pulseDurationMs,
      strongMagnitude: round4(duty * duty),
      weakMagnitude: round4(duty),
    });
  }

  const configuredPorts = options.seats ?? [0, 1, 2, 3];
  const ports: PortWindowState[] = [];
  const seenPorts = new Set<number>();
  for (const port of configuredPorts) {
    if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 0 || port > 3) continue;
    if (seenPorts.has(port)) continue;
    seenPorts.add(port);
    const mappedSeat = portToSeat(port);
    if (!isValidSeat(mappedSeat)) continue;
    ports.push({
      port,
      seat: mappedSeat,
      samples: new Uint8Array(windowSize),
      cursor: 0,
      sum: 0,
      active: false,
    });
  }

  let closed = false;
  let pulsesSent = 0;
  let suppressedReplays = 0;
  let unsupportedCalls = 0;
  let activeMask = 0;
  let watchdogStops = 0;
  let watchdogHandle: HapticTimerHandle | null = null;
  let watchdogGen = 0;
  let lastLiveMs: number | null = null;

  function clearWatchdog(): void {
    watchdogGen++;
    if (watchdogHandle !== null) {
      const handle = watchdogHandle;
      watchdogHandle = null;
      try {
        clearTimer(handle);
      } catch {}
    }
  }

  function clearWindows(): void {
    for (let i = 0; i < ports.length; i++) {
      const p = ports[i]!;
      p.samples.fill(0);
      p.cursor = 0;
      p.sum = 0;
    }
  }

  function stopAllActivePorts(): void {
    clearWatchdog();
    clearWindows();
    for (let i = 0; i < ports.length; i++) {
      const p = ports[i]!;
      if (p.active) {
        p.active = false;
        haptics.stop(p.seat);
      }
    }
    activeMask = 0;
    lastLiveMs = null;
  }

  function armWatchdog(): void {
    clearWatchdog();
    if (closed || activeMask === 0) return;
    const gen = watchdogGen;
    watchdogHandle = setTimer(() => {
      if (closed || gen !== watchdogGen) return;
      watchdogHandle = null;
      if (activeMask === 0) return;
      watchdogStops++;
      stopAllActivePorts();
    }, watchdogMs);
  }

  function update(mask: number, meta?: RumbleUpdateMeta): void {
    if (closed) return;

    if (meta?.paused === true) {
      stopAllActivePorts();
      return;
    }

    // Never vibrate or feed PWM smoothing during rollback replay.
    if (meta?.isReplay === true) {
      suppressedReplays++;
      return;
    }

    const sanitizedMask = typeof mask === 'number' && Number.isFinite(mask) ? (mask | 0) & 0x0f : 0;
    const currentMs =
      meta?.nowMs !== undefined && Number.isFinite(meta.nowMs) ? meta.nowMs : nowFn();

    // If a long stall elapsed since the last live tick, discard stale PWM history.
    if (lastLiveMs !== null && Number.isFinite(currentMs) && currentMs - lastLiveMs >= watchdogMs) {
      clearWindows();
    }
    lastLiveMs = Number.isFinite(currentMs) ? currentMs : null;

    let nextActiveMask = 0;
    for (let i = 0; i < ports.length; i++) {
      const p = ports[i]!;
      const bit = (sanitizedMask >> p.port) & 1;
      const evicted = p.samples[p.cursor]!;
      p.samples[p.cursor] = bit;
      const nextCursor = p.cursor + 1;
      p.cursor = nextCursor === windowSize ? 0 : nextCursor;
      const sum = p.sum + bit - evicted;
      p.sum = sum;

      if (sum > 0) {
        const sent = haptics.playPulse(dutyPulses[sum]!, p.seat);
        if (sent) {
          pulsesSent++;
        } else {
          const canSend =
            haptics.isEnabled() &&
            (typeof haptics.isClosed !== 'function' || !haptics.isClosed()) &&
            (typeof haptics.getIntensity !== 'function' || haptics.getIntensity() > 0);
          if (canSend) unsupportedCalls++;
        }
        p.active = true;
        nextActiveMask |= 1 << p.port;
      } else if (p.active) {
        p.active = false;
        haptics.stop(p.seat);
      }
    }

    activeMask = nextActiveMask;
    if (activeMask !== 0) {
      armWatchdog();
    } else {
      clearWatchdog();
    }
  }

  function reset(): void {
    stopAllActivePorts();
  }

  function close(): void {
    if (closed) return;
    closed = true;
    stopAllActivePorts();
  }

  return {
    update,
    reset,
    close,
    isClosed: () => closed,
    stats: () => ({
      pulsesSent,
      suppressedReplays,
      unsupportedCalls,
      activeMask,
      watchdogStops,
    }),
  };
}
