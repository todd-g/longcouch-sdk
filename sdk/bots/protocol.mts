// Typed host/bot message contract and strict boundary validators for bots.
// Observations are restricted to plain, bounded, role-filtered data — never raw
// emulator memory, TypedArrays, ArrayBuffers, functions, or class instances.
// Endpoints isolate scheduling/crashes, not permissions or untrusted code.
import type { Slot } from '../pad.ts';
import type { PadInput } from '../pad.ts';

export type { PadInput, Slot };

export const PROTOCOL_VERSION = 1 as const;

export const NEUTRAL_PAD: Readonly<PadInput> = Object.freeze({
  buttons: 0,
  lx: 0,
  ly: 0,
  cx: 0,
  cy: 0,
});

export interface ControlLimits {
  /** Unsigned 32-bit bitmask of legal button bits. */
  readonly buttonMask: number;
  /** Inclusive integer range for main analog stick axes (lx, ly). Must include 0. */
  readonly stickMin: number;
  readonly stickMax: number;
  /** Inclusive integer range for secondary/C-stick axes (cx, cy). Must include 0. */
  readonly cStickMin: number;
  readonly cStickMax: number;
}

export const DEFAULT_CONTROL_LIMITS: ControlLimits = Object.freeze({
  buttonMask: 0xffff,
  stickMin: -80,
  stickMax: 80,
  cStickMin: -80,
  cStickMax: 80,
});

export type ObservationPrimitive = boolean | number | string | null;
export type ObservationValue =
  | ObservationPrimitive
  | readonly ObservationValue[]
  | { readonly [key: string]: ObservationValue };
export type ObservationRecord = { readonly [key: string]: ObservationValue };

/** Allowed non-privileged observation views. Offline training uses a separate interface. */
export type ObservationView = 'player' | 'public';

export interface BotObservation {
  readonly schema: string;
  readonly view: ObservationView;
  readonly fields: ObservationRecord;
}

export interface ObservationBounds {
  readonly maxDepth: number;
  readonly maxKeysPerObject: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  readonly maxNodes: number;
  readonly maxBytes: number;
}

export const DEFAULT_OBSERVATION_BOUNDS: ObservationBounds = Object.freeze({
  maxDepth: 4,
  maxKeysPerObject: 32,
  maxArrayLength: 64,
  maxStringLength: 128,
  maxNodes: 256,
  maxBytes: 4096,
});

export interface BotInitMessage {
  readonly version: typeof PROTOCOL_VERSION;
  readonly kind: 'bot.init';
  readonly seat: Slot;
  readonly generation: number;
  readonly controls: ControlLimits;
  readonly observationSchema: string;
  readonly view: ObservationView;
}

export interface BotStepRequest {
  readonly version: typeof PROTOCOL_VERSION;
  readonly kind: 'bot.step';
  readonly seat: Slot;
  readonly generation: number;
  readonly sourceFrame: number;
  readonly targetFrame: number;
  readonly deadlineMs: number;
  readonly controls: ControlLimits;
  readonly observation: BotObservation;
}

export interface BotStopMessage {
  readonly version: typeof PROTOCOL_VERSION;
  readonly kind: 'bot.stop';
  readonly seat: Slot;
  readonly generation: number;
  readonly reason: string;
}

export type HostToBotMessage = BotInitMessage | BotStepRequest | BotStopMessage;

export type BotMode = 'deterministic' | 'trained' | 'hybrid';

export interface BotReadyMessage {
  readonly version: typeof PROTOCOL_VERSION;
  readonly kind: 'bot.ready';
  readonly seat: Slot;
  readonly generation: number;
  readonly name?: string;
  readonly mode?: BotMode;
  readonly playerViewOnly?: boolean;
}

export interface BotStepReply {
  readonly version: typeof PROTOCOL_VERSION;
  readonly kind: 'bot.input';
  readonly seat: Slot;
  readonly generation: number;
  readonly targetFrame: number;
  readonly pad: PadInput;
}

export type BotToHostMessage = BotReadyMessage | BotStepReply;

// A structured clone can carry anything, including a payload outside this
// protocol. Never use MessageEvent's default (any) or assume BotToHostMessage
// on receipt. Node and memory endpoints follow this same decoding boundary.
type UntrustedPayload = MessageEvent<unknown>['data'];
export type BotMessageListener = (payload: UntrustedPayload) => void;

/**
 * Injectable transport endpoint between the host provider and one bot instance.
 * May wrap a local Node worker_threads Worker, a Web Worker / MessagePort, or an
 * in-memory test double. Does not load untrusted code or enforce a sandbox.
 */
export interface BotEndpoint {
  postMessage(message: HostToBotMessage): void;
  onMessage(handler: BotMessageListener): () => void;
  onError?(handler: (cause: unknown) => void): () => void;
  onClose?(handler: (code?: number) => void): () => void;
  terminate(): void | Promise<void>;
}

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

const encoder = new TextEncoder();

export const isSlot = (value: UntrustedPayload): value is Slot =>
  value === 0 || value === 1 || value === 2 || value === 3;

export const isFrameIndex = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const isGeneration = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const padEquals = (a: Readonly<PadInput>, b: Readonly<PadInput>): boolean =>
  a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: UntrustedPayload): value is object {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value)) return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  if (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyDataProperty<T extends object>(obj: T, key: string): boolean {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return desc !== undefined && 'value' in desc;
}

// Reading via the descriptor never invokes a getter or an inherited field.
function field<T extends object>(obj: T, key: string): UntrustedPayload {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

function isObservationRecord(value: ObservationValue): value is ObservationRecord {
  return isPlainObject(value);
}

export function isValidSchemaName(schema: UntrustedPayload): schema is string {
  return (
    typeof schema === 'string' &&
    schema.length >= 1 &&
    schema.length <= 64 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(schema)
  );
}

export function isObservationView(view: UntrustedPayload): view is ObservationView {
  return view === 'player' || view === 'public';
}

export function validateControlLimits(raw: UntrustedPayload): ValidationResult<ControlLimits> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'controls must be a plain object' };
  const keys = Object.keys(raw);
  if (keys.length !== 5) return { ok: false, reason: 'controls must have exactly 5 fields' };
  const buttonMask = field(raw, 'buttonMask');
  const stickMin = field(raw, 'stickMin');
  const stickMax = field(raw, 'stickMax');
  const cStickMin = field(raw, 'cStickMin');
  const cStickMax = field(raw, 'cStickMax');
  if (typeof buttonMask !== 'number' || !Number.isInteger(buttonMask) || buttonMask < 0 || buttonMask > 0xffffffff) {
    return { ok: false, reason: 'buttonMask must be an unsigned 32-bit integer' };
  }
  const integer = (v: UntrustedPayload): v is number => typeof v === 'number' && Number.isInteger(v);
  if (!integer(stickMin) || !integer(stickMax)) return { ok: false, reason: 'stick bounds must be integers' };
  if (!integer(cStickMin) || !integer(cStickMax)) return { ok: false, reason: 'cStick bounds must be integers' };
  const legal = (min: number, max: number) => min >= -32768 && min <= 0 && max >= 0 && max <= 32767;
  if (!legal(stickMin, stickMax))
    return { ok: false, reason: 'stick bounds must stay within [-32768, 32767] and include 0' };
  if (!legal(cStickMin, cStickMax))
    return { ok: false, reason: 'cStick bounds must stay within [-32768, 32767] and include 0' };
  return {
    ok: true,
    value: Object.freeze({
      buttonMask: buttonMask === 0 ? 0 : buttonMask,
      stickMin: stickMin === 0 ? 0 : stickMin,
      stickMax: stickMax === 0 ? 0 : stickMax,
      cStickMin: cStickMin === 0 ? 0 : cStickMin,
      cStickMax: cStickMax === 0 ? 0 : cStickMax,
    }),
  };
}

export function resolveObservationBounds(overrides?: Partial<ObservationBounds>): ObservationBounds {
  const merged: ObservationBounds = {
    maxDepth: overrides?.maxDepth ?? DEFAULT_OBSERVATION_BOUNDS.maxDepth,
    maxKeysPerObject: overrides?.maxKeysPerObject ?? DEFAULT_OBSERVATION_BOUNDS.maxKeysPerObject,
    maxArrayLength: overrides?.maxArrayLength ?? DEFAULT_OBSERVATION_BOUNDS.maxArrayLength,
    maxStringLength: overrides?.maxStringLength ?? DEFAULT_OBSERVATION_BOUNDS.maxStringLength,
    maxNodes: overrides?.maxNodes ?? DEFAULT_OBSERVATION_BOUNDS.maxNodes,
    maxBytes: overrides?.maxBytes ?? DEFAULT_OBSERVATION_BOUNDS.maxBytes,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
      throw new RangeError(`Invalid observation bound ${k}`);
    }
  }
  return Object.freeze(merged);
}

/**
 * Validates and deep-clones an observation into a frozen, plain, JSON-safe object.
 * Rejects raw buffers, TypedArrays, class instances, getters, non-finite numbers,
 * cycles, forbidden keys, and oversized payloads.
 */
export function validateObservation(
  input: UntrustedPayload,
  bounds: ObservationBounds = DEFAULT_OBSERVATION_BOUNDS,
): ValidationResult<BotObservation> {
  if (!isPlainObject(input)) return { ok: false, reason: 'observation must be a plain object' };
  const topKeys = Object.keys(input);
  if (topKeys.length !== 3 || !topKeys.includes('schema') || !topKeys.includes('view') || !topKeys.includes('fields')) {
    return { ok: false, reason: 'observation must have only schema, view, and fields' };
  }
  for (const key of topKeys) {
    if (!hasOnlyDataProperty(input, key)) return { ok: false, reason: `observation.${key} must be a data property` };
  }
  const schema = field(input, 'schema');
  const view = field(input, 'view');
  const rawFields = field(input, 'fields');
  if (!isValidSchemaName(schema)) return { ok: false, reason: 'invalid observation schema' };
  if (!isObservationView(view)) return { ok: false, reason: 'observation view must be player or public' };
  if (!isPlainObject(rawFields)) return { ok: false, reason: 'observation.fields must be a plain object' };

  let nodes = 0;
  const active = new Set<object>();

  const cloneValue = (value: UntrustedPayload, depth: number, path: string): ValidationResult<ObservationValue> => {
    nodes += 1;
    if (nodes > bounds.maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${bounds.maxNodes})` };

    if (value === null || typeof value === 'boolean') return { ok: true, value };
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return { ok: false, reason: `${path} must be a finite number` };
      return { ok: true, value: Object.is(value, -0) ? 0 : value };
    }
    if (typeof value === 'string') {
      if (value.length > bounds.maxStringLength) {
        return { ok: false, reason: `${path} exceeds maxStringLength (${bounds.maxStringLength})` };
      }
      return { ok: true, value };
    }

    if (typeof value !== 'object') {
      return { ok: false, reason: `${path} has unsupported type ${typeof value}` };
    }
    if (
      ArrayBuffer.isView(value) ||
      value instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
    ) {
      return { ok: false, reason: `${path} must not contain raw binary or memory buffers` };
    }
    if (depth >= bounds.maxDepth) {
      return { ok: false, reason: `${path} exceeds maxDepth (${bounds.maxDepth})` };
    }
    if (active.has(value)) {
      return { ok: false, reason: `${path} contains a circular reference` };
    }

    if (Array.isArray(value)) {
      if (value.length > bounds.maxArrayLength) {
        return { ok: false, reason: `${path} exceeds maxArrayLength (${bounds.maxArrayLength})` };
      }
      active.add(value);
      try {
        const out: ObservationValue[] = [];
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) return { ok: false, reason: `${path}[${i}] must not be sparse` };
          const desc = Object.getOwnPropertyDescriptor(value, i);
          if (!desc || desc.get || desc.set) return { ok: false, reason: `${path}[${i}] must be a data property` };
          const item = cloneValue(desc.value, depth + 1, `${path}[${i}]`);
          if (!item.ok) return item;
          out.push(item.value);
        }
        return { ok: true, value: Object.freeze(out) };
      } finally {
        active.delete(value);
      }
    }

    if (!isPlainObject(value)) {
      return { ok: false, reason: `${path} must be a plain object` };
    }

    const keys = Object.keys(value);
    if (keys.length > bounds.maxKeysPerObject) {
      return { ok: false, reason: `${path} exceeds maxKeysPerObject (${bounds.maxKeysPerObject})` };
    }
    active.add(value);
    try {
      const out: Record<string, ObservationValue> = {};
      for (const key of keys) {
        if (FORBIDDEN_KEYS.has(key)) return { ok: false, reason: `${path}.${key} is forbidden` };
        if (key.length > bounds.maxStringLength) {
          return { ok: false, reason: `${path} key exceeds maxStringLength` };
        }
        if (!hasOnlyDataProperty(value, key)) {
          return { ok: false, reason: `${path}.${key} must be a data property` };
        }
        const entry = cloneValue(field(value, key), depth + 1, `${path}.${key}`);
        if (!entry.ok) return entry;
        out[key] = entry.value;
      }
      return { ok: true, value: Object.freeze(out) };
    } finally {
      active.delete(value);
    }
  };

  const fields = cloneValue(rawFields, 0, 'fields');
  if (!fields.ok) return fields;
  if (!isObservationRecord(fields.value)) return { ok: false, reason: 'observation.fields must be a plain object' };
  const observation: BotObservation = Object.freeze({
    schema,
    view,
    fields: fields.value,
  });
  const encodedBytes = encoder.encode(JSON.stringify(observation)).byteLength;
  if (encodedBytes > bounds.maxBytes) {
    return { ok: false, reason: `observation exceeds maxBytes (${encodedBytes} > ${bounds.maxBytes})` };
  }
  return { ok: true, value: observation };
}

export function validatePadInput(raw: UntrustedPayload, controls: ControlLimits): ValidationResult<Readonly<PadInput>> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'pad must be a plain object' };
  const keys = Object.keys(raw);
  if (keys.length !== 5) return { ok: false, reason: 'pad must contain exactly buttons, lx, ly, cx, cy' };
  for (const key of ['buttons', 'lx', 'ly', 'cx', 'cy'] as const) {
    if (!(key in raw) || !hasOnlyDataProperty(raw, key)) {
      return { ok: false, reason: `pad.${key} missing or accessor` };
    }
  }
  const buttons = field(raw, 'buttons');
  const lx = field(raw, 'lx');
  const ly = field(raw, 'ly');
  const cx = field(raw, 'cx');
  const cy = field(raw, 'cy');
  if (
    typeof buttons !== 'number' ||
    typeof lx !== 'number' ||
    typeof ly !== 'number' ||
    typeof cx !== 'number' ||
    typeof cy !== 'number'
  ) {
    return { ok: false, reason: 'pad fields must be numbers' };
  }
  if (
    !Number.isInteger(buttons) ||
    !Number.isInteger(lx) ||
    !Number.isInteger(ly) ||
    !Number.isInteger(cx) ||
    !Number.isInteger(cy)
  ) {
    return { ok: false, reason: 'pad fields must be finite integers' };
  }
  if (buttons < 0 || buttons > 0xffffffff) {
    return { ok: false, reason: 'buttons out of unsigned 32-bit range' };
  }
  if ((buttons & controls.buttonMask) >>> 0 !== buttons >>> 0) {
    return { ok: false, reason: 'buttons includes disallowed bits outside buttonMask' };
  }
  if (lx < controls.stickMin || lx > controls.stickMax || ly < controls.stickMin || ly > controls.stickMax) {
    return { ok: false, reason: 'main stick axis out of legal range' };
  }
  if (cx < controls.cStickMin || cx > controls.cStickMax || cy < controls.cStickMin || cy > controls.cStickMax) {
    return { ok: false, reason: 'c-stick axis out of legal range' };
  }
  return {
    ok: true,
    value: Object.freeze({
      buttons: buttons === 0 ? 0 : buttons,
      lx: lx === 0 ? 0 : lx,
      ly: ly === 0 ? 0 : ly,
      cx: cx === 0 ? 0 : cx,
      cy: cy === 0 ? 0 : cy,
    }),
  };
}

export type ParsedBotEnvelope =
  | {
      readonly ok: true;
      readonly kind: 'bot.ready';
      readonly seat: Slot;
      readonly generation: number;
      readonly name: string | null;
      readonly mode: BotMode | null;
      readonly playerViewOnly: boolean | null;
    }
  | {
      readonly ok: true;
      readonly kind: 'bot.input';
      readonly seat: Slot;
      readonly generation: number;
      readonly targetFrame: number;
      readonly rawPad: unknown;
    }
  | { readonly ok: false; readonly reason: string };

export function parseBotEnvelope(raw: UntrustedPayload): ParsedBotEnvelope {
  if (!isPlainObject(raw)) return { ok: false, reason: 'message must be a plain object' };
  const keys = Object.keys(raw);
  for (const key of keys) {
    if (!hasOnlyDataProperty(raw, key)) return { ok: false, reason: `message.${key} must be a data property` };
  }
  const version = field(raw, 'version'),
    seat = field(raw, 'seat'),
    generation = field(raw, 'generation'),
    kind = field(raw, 'kind');
  if (version !== PROTOCOL_VERSION) return { ok: false, reason: 'unsupported protocol version' };
  if (!isSlot(seat)) return { ok: false, reason: 'invalid seat' };
  if (!isGeneration(generation)) return { ok: false, reason: 'invalid generation' };

  if (kind === 'bot.ready') {
    const allowed = new Set(['version', 'kind', 'seat', 'generation', 'name', 'mode', 'playerViewOnly']);
    for (const key of keys) {
      if (!allowed.has(key)) return { ok: false, reason: `unexpected field ${key} in bot.ready` };
    }
    const name = field(raw, 'name'),
      mode = field(raw, 'mode'),
      playerViewOnly = field(raw, 'playerViewOnly');
    if (name !== undefined && (typeof name !== 'string' || name.length === 0 || name.length > 64))
      return { ok: false, reason: 'invalid bot name' };
    if (mode !== undefined && mode !== 'deterministic' && mode !== 'trained' && mode !== 'hybrid')
      return { ok: false, reason: 'invalid bot mode' };
    if (playerViewOnly !== undefined && typeof playerViewOnly !== 'boolean')
      return { ok: false, reason: 'invalid playerViewOnly' };
    return {
      ok: true,
      kind,
      seat,
      generation,
      name: name ?? null,
      mode: mode ?? null,
      playerViewOnly: playerViewOnly ?? null,
    };
  }

  if (kind === 'bot.input') {
    if (keys.length !== 6 || !keys.includes('targetFrame') || !keys.includes('pad')) {
      return { ok: false, reason: 'bot.input must have exact envelope fields' };
    }
    const targetFrame = field(raw, 'targetFrame');
    if (!isFrameIndex(targetFrame)) return { ok: false, reason: 'invalid targetFrame' };
    return { ok: true, kind, seat, generation, targetFrame, rawPad: field(raw, 'pad') };
  }

  return { ok: false, reason: 'unknown message kind' };
}
