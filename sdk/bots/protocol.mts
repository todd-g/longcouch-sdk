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
const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer === 'function';
const SCHEMA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
let lastValidSchema = '';

export const isSlot = (value: UntrustedPayload): value is Slot =>
  value === 0 || value === 1 || value === 2 || value === 3;

export const isFrameIndex = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const isGeneration = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const padEquals = (a: Readonly<PadInput>, b: Readonly<PadInput>): boolean =>
  a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;

function isForbiddenKey(key: string): boolean {
  const c = key.charCodeAt(0);
  if (c !== 95 && c !== 99 && c !== 112) return false;
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function isPlainObject(value: UntrustedPayload): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  return true;
}

// Reading via the descriptor never invokes a getter or an inherited field.
function field<T extends object>(obj: T, key: string): UntrustedPayload {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

export function isValidSchemaName(schema: UntrustedPayload): schema is string {
  if (typeof schema !== 'string') return false;
  if (schema === lastValidSchema && schema.length > 0) return true;
  if (schema.length >= 1 && schema.length <= 64 && SCHEMA_NAME_RE.test(schema)) {
    lastValidSchema = schema;
    return true;
  }
  return false;
}

export function isObservationView(view: UntrustedPayload): view is ObservationView {
  return view === 'player' || view === 'public';
}

export function validateControlLimits(raw: UntrustedPayload): ValidationResult<ControlLimits> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'controls must be a plain object' };
  if (Object.keys(raw).length !== 5) return { ok: false, reason: 'controls must have exactly 5 fields' };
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

const VALIDATE_FAIL = Symbol('validate-fail');

interface ObservationWalkState {
  nodes: number;
  upperBoundBytes: number;
  failReason: string;
  ancestors: object[] | null;
  readonly rawFields: object;
  readonly maxDepth: number;
  readonly maxKeysPerObject: number;
  readonly maxArrayLength: number;
  readonly maxStringLength: number;
  readonly maxNodes: number;
}

function clonePlainObject(
  obj: object,
  depth: number,
  st: ObservationWalkState,
): ObservationRecord | typeof VALIDATE_FAIL {
  st.nodes += 1;
  if (st.nodes > st.maxNodes) {
    st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
    return VALIDATE_FAIL;
  }
  const keys = Object.keys(obj);
  const len = keys.length;
  if (len > st.maxKeysPerObject) {
    st.failReason = `observation object exceeds maxKeysPerObject (${st.maxKeysPerObject})`;
    return VALIDATE_FAIL;
  }
  if (depth > 0) {
    if (st.ancestors === null) st.ancestors = [st.rawFields];
    st.ancestors.push(obj);
  }
  st.upperBoundBytes += 2; // {}
  try {
    const out: Record<string, ObservationValue> = {};
    for (let i = 0; i < len; i++) {
      const key = keys[i]!;
      if (isForbiddenKey(key)) {
        st.failReason = `observation key ${key} is forbidden`;
        return VALIDATE_FAIL;
      }
      if (key.length > st.maxStringLength) {
        st.failReason = 'observation key exceeds maxStringLength';
        return VALIDATE_FAIL;
      }
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || !('value' in desc)) {
        st.failReason = `observation.${key} must be a data property`;
        return VALIDATE_FAIL;
      }
      st.upperBoundBytes += 4 + key.length * 6; // "key":,
      const v = desc.value;
      const t = typeof v;
      if (t === 'number') {
        if (++st.nodes > st.maxNodes) {
          st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
          return VALIDATE_FAIL;
        }
        if (!Number.isFinite(v as number)) {
          st.failReason = 'observation contains a non-finite number';
          return VALIDATE_FAIL;
        }
        st.upperBoundBytes += 26;
        out[key] = v === 0 ? 0 : (v as number);
      } else if (t === 'boolean') {
        if (++st.nodes > st.maxNodes) {
          st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
          return VALIDATE_FAIL;
        }
        st.upperBoundBytes += v ? 4 : 5;
        out[key] = v as boolean;
      } else if (t === 'string') {
        if (++st.nodes > st.maxNodes) {
          st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
          return VALIDATE_FAIL;
        }
        if ((v as string).length > st.maxStringLength) {
          st.failReason = `observation string exceeds maxStringLength (${st.maxStringLength})`;
          return VALIDATE_FAIL;
        }
        st.upperBoundBytes += 2 + (v as string).length * 6;
        out[key] = v as string;
      } else if (v === null) {
        if (++st.nodes > st.maxNodes) {
          st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
          return VALIDATE_FAIL;
        }
        st.upperBoundBytes += 4;
        out[key] = null;
      } else {
        const entry = cloneObservationValue(v, depth + 1, st);
        if (entry === VALIDATE_FAIL) return VALIDATE_FAIL;
        out[key] = entry;
      }
    }
    return Object.freeze(out);
  } finally {
    if (depth > 0 && st.ancestors !== null) st.ancestors.pop();
  }
}

function cloneObservationValue(
  value: UntrustedPayload,
  depth: number,
  st: ObservationWalkState,
): ObservationValue | typeof VALIDATE_FAIL {
  const t = typeof value;
  if (t === 'number') {
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    if (!Number.isFinite(value as number)) {
      st.failReason = 'observation contains a non-finite number';
      return VALIDATE_FAIL;
    }
    st.upperBoundBytes += 26;
    return value === 0 ? 0 : (value as number);
  }
  if (t === 'boolean') {
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    st.upperBoundBytes += value ? 4 : 5;
    return value as boolean;
  }
  if (t === 'string') {
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    const s = value as string;
    if (s.length > st.maxStringLength) {
      st.failReason = `observation string exceeds maxStringLength (${st.maxStringLength})`;
      return VALIDATE_FAIL;
    }
    st.upperBoundBytes += 2 + s.length * 6;
    return s;
  }
  if (value === null) {
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    st.upperBoundBytes += 4;
    return null;
  }
  if (t !== 'object') {
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    st.failReason = `observation has unsupported type ${t}`;
    return VALIDATE_FAIL;
  }

  const obj = value as object;
  if (Array.isArray(obj)) {
    if (depth >= st.maxDepth) {
      st.failReason = `observation exceeds maxDepth (${st.maxDepth})`;
      return VALIDATE_FAIL;
    }
    if (st.ancestors !== null && st.ancestors.includes(obj)) {
      st.failReason = 'observation contains a circular reference';
      return VALIDATE_FAIL;
    }
    if (++st.nodes > st.maxNodes) {
      st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
      return VALIDATE_FAIL;
    }
    const len = obj.length;
    if (len > st.maxArrayLength) {
      st.failReason = `observation array exceeds maxArrayLength (${st.maxArrayLength})`;
      return VALIDATE_FAIL;
    }
    if (st.ancestors === null) st.ancestors = [st.rawFields];
    st.ancestors.push(obj);
    st.upperBoundBytes += 2 + len; // [] + commas
    try {
      const out = new Array<ObservationValue>(len);
      for (let i = 0; i < len; i++) {
        const desc = Object.getOwnPropertyDescriptor(obj, i);
        if (!desc) {
          st.failReason = `observation array[${i}] must not be sparse`;
          return VALIDATE_FAIL;
        }
        if (desc.get || desc.set) {
          st.failReason = `observation array[${i}] must be a data property`;
          return VALIDATE_FAIL;
        }
        const v = desc.value;
        const t = typeof v;
        if (t === 'number') {
          if (++st.nodes > st.maxNodes) {
            st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
            return VALIDATE_FAIL;
          }
          if (!Number.isFinite(v as number)) {
            st.failReason = 'observation contains a non-finite number';
            return VALIDATE_FAIL;
          }
          st.upperBoundBytes += 26;
          out[i] = v === 0 ? 0 : (v as number);
        } else if (t === 'boolean') {
          if (++st.nodes > st.maxNodes) {
            st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
            return VALIDATE_FAIL;
          }
          st.upperBoundBytes += v ? 4 : 5;
          out[i] = v as boolean;
        } else if (t === 'string') {
          if (++st.nodes > st.maxNodes) {
            st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
            return VALIDATE_FAIL;
          }
          if ((v as string).length > st.maxStringLength) {
            st.failReason = `observation string exceeds maxStringLength (${st.maxStringLength})`;
            return VALIDATE_FAIL;
          }
          st.upperBoundBytes += 2 + (v as string).length * 6;
          out[i] = v as string;
        } else if (v === null) {
          if (++st.nodes > st.maxNodes) {
            st.failReason = `observation exceeds maxNodes (${st.maxNodes})`;
            return VALIDATE_FAIL;
          }
          st.upperBoundBytes += 4;
          out[i] = null;
        } else {
          const item = cloneObservationValue(v, depth + 1, st);
          if (item === VALIDATE_FAIL) return VALIDATE_FAIL;
          out[i] = item;
        }
      }
      return Object.freeze(out);
    } finally {
      st.ancestors.pop();
    }
  }

  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    if (
      ArrayBuffer.isView(obj) ||
      obj instanceof ArrayBuffer ||
      (HAS_SHARED_ARRAY_BUFFER && obj instanceof SharedArrayBuffer)
    ) {
      st.failReason = 'observation must not contain raw binary or memory buffers';
    } else {
      st.failReason = 'observation value must be a plain object';
    }
    return VALIDATE_FAIL;
  }
  if (ArrayBuffer.isView(obj)) {
    st.failReason = 'observation must not contain raw binary or memory buffers';
    return VALIDATE_FAIL;
  }
  if (depth >= st.maxDepth) {
    st.failReason = `observation exceeds maxDepth (${st.maxDepth})`;
    return VALIDATE_FAIL;
  }
  if (obj === st.rawFields || (st.ancestors !== null && st.ancestors.includes(obj))) {
    st.failReason = 'observation contains a circular reference';
    return VALIDATE_FAIL;
  }

  return clonePlainObject(obj, depth, st);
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
  if (Object.keys(input).length !== 3) {
    return { ok: false, reason: 'observation must have only schema, view, and fields' };
  }
  const dSchema = Object.getOwnPropertyDescriptor(input, 'schema');
  const dView = Object.getOwnPropertyDescriptor(input, 'view');
  const dFields = Object.getOwnPropertyDescriptor(input, 'fields');
  if (!dSchema || !dView || !dFields || !dSchema.enumerable || !dView.enumerable || !dFields.enumerable) {
    return { ok: false, reason: 'observation must have only schema, view, and fields' };
  }
  if (!('value' in dSchema)) return { ok: false, reason: 'observation.schema must be a data property' };
  if (!('value' in dView)) return { ok: false, reason: 'observation.view must be a data property' };
  if (!('value' in dFields)) return { ok: false, reason: 'observation.fields must be a data property' };

  const schema = dSchema.value;
  const view = dView.value;
  const rawFields = dFields.value;
  if (!isValidSchemaName(schema)) return { ok: false, reason: 'invalid observation schema' };
  if (!isObservationView(view)) return { ok: false, reason: 'observation view must be player or public' };
  if (!isPlainObject(rawFields)) return { ok: false, reason: 'observation.fields must be a plain object' };

  // Fast register-resident loop for top-level fields; allocates ObservationWalkState
  // lazily only if a nested object or array value is encountered.
  const maxDepth = bounds.maxDepth;
  const maxKeysPerObject = bounds.maxKeysPerObject;
  const maxArrayLength = bounds.maxArrayLength;
  const maxStringLength = bounds.maxStringLength;
  const maxNodes = bounds.maxNodes;

  let nodes = 1;
  if (nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
  const keys = Object.keys(rawFields);
  const len = keys.length;
  if (len > maxKeysPerObject) {
    return { ok: false, reason: `observation object exceeds maxKeysPerObject (${maxKeysPerObject})` };
  }

  let upperBoundBytes = 35 + schema.length + view.length; // 33 + 2 for fields `{}`
  let st: ObservationWalkState | null = null;
  const out: Record<string, ObservationValue> = {};

  for (let i = 0; i < len; i++) {
    const key = keys[i]!;
    if (isForbiddenKey(key)) return { ok: false, reason: `observation key ${key} is forbidden` };
    if (key.length > maxStringLength) return { ok: false, reason: 'observation key exceeds maxStringLength' };
    const desc = Object.getOwnPropertyDescriptor(rawFields, key);
    if (!desc || !('value' in desc)) return { ok: false, reason: `observation.${key} must be a data property` };
    upperBoundBytes += 4 + key.length * 6; // "key":,
    const v = desc.value;
    const t = typeof v;
    if (t === 'number') {
      if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
      if (!Number.isFinite(v as number)) return { ok: false, reason: 'observation contains a non-finite number' };
      upperBoundBytes += 26;
      out[key] = v === 0 ? 0 : (v as number);
    } else if (t === 'boolean') {
      if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
      upperBoundBytes += v ? 4 : 5;
      out[key] = v as boolean;
    } else if (t === 'string') {
      if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
      if ((v as string).length > maxStringLength) {
        return { ok: false, reason: `observation string exceeds maxStringLength (${maxStringLength})` };
      }
      upperBoundBytes += 2 + (v as string).length * 6;
      out[key] = v as string;
    } else if (v === null) {
      if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
      upperBoundBytes += 4;
      out[key] = null;
    } else {
      if (st === null) {
        st = {
          nodes,
          upperBoundBytes,
          failReason: '',
          ancestors: null,
          rawFields,
          maxDepth,
          maxKeysPerObject,
          maxArrayLength,
          maxStringLength,
          maxNodes,
        };
      } else {
        st.nodes = nodes;
        st.upperBoundBytes = upperBoundBytes;
      }
      const entry = cloneObservationValue(v, 1, st);
      if (entry === VALIDATE_FAIL) return { ok: false, reason: st.failReason };
      nodes = st.nodes;
      upperBoundBytes = st.upperBoundBytes;
      out[key] = entry;
    }
  }

  const observation: BotObservation = Object.freeze({
    schema,
    view,
    fields: Object.freeze(out),
  });
  if (upperBoundBytes > bounds.maxBytes) {
    const encodedBytes = encoder.encode(JSON.stringify(observation)).byteLength;
    if (encodedBytes > bounds.maxBytes) {
      return { ok: false, reason: `observation exceeds maxBytes (${encodedBytes} > ${bounds.maxBytes})` };
    }
  }
  return { ok: true, value: observation };
}

export function validatePadInput(raw: UntrustedPayload, controls: ControlLimits): ValidationResult<Readonly<PadInput>> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'pad must be a plain object' };
  const keys = Object.keys(raw);
  if (keys.length !== 5) return { ok: false, reason: 'pad must contain exactly buttons, lx, ly, cx, cy' };

  let buttons: UntrustedPayload;
  let lx: UntrustedPayload;
  let ly: UntrustedPayload;
  let cx: UntrustedPayload;
  let cy: UntrustedPayload;
  for (let i = 0; i < 5; i++) {
    const key = keys[i]!;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !('value' in desc)) return { ok: false, reason: `pad.${key} missing or accessor` };
    switch (key) {
      case 'buttons':
        buttons = desc.value;
        break;
      case 'lx':
        lx = desc.value;
        break;
      case 'ly':
        ly = desc.value;
        break;
      case 'cx':
        cx = desc.value;
        break;
      case 'cy':
        cy = desc.value;
        break;
      default:
        return { ok: false, reason: 'pad must contain exactly buttons, lx, ly, cx, cy' };
    }
  }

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
  if (buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0) {
    return { ok: true, value: NEUTRAL_PAD };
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
  const keyCount = keys.length;
  let version: UntrustedPayload;
  let seat: UntrustedPayload;
  let generation: UntrustedPayload;
  let kind: UntrustedPayload;
  let targetFrame: UntrustedPayload;
  let rawPad: UntrustedPayload;
  let name: UntrustedPayload;
  let mode: UntrustedPayload;
  let playerViewOnly: UntrustedPayload;
  let hasTargetFrame = false;
  let hasPad = false;
  let unknownKey: string | null = null;

  for (let i = 0; i < keyCount; i++) {
    const key = keys[i]!;
    const desc = Object.getOwnPropertyDescriptor(raw, key);
    if (!desc || !('value' in desc)) return { ok: false, reason: `message.${key} must be a data property` };
    switch (key) {
      case 'version':
        version = desc.value;
        break;
      case 'seat':
        seat = desc.value;
        break;
      case 'generation':
        generation = desc.value;
        break;
      case 'kind':
        kind = desc.value;
        break;
      case 'targetFrame':
        hasTargetFrame = true;
        targetFrame = desc.value;
        break;
      case 'pad':
        hasPad = true;
        rawPad = desc.value;
        break;
      case 'name':
        name = desc.value;
        break;
      case 'mode':
        mode = desc.value;
        break;
      case 'playerViewOnly':
        playerViewOnly = desc.value;
        break;
      default:
        if (unknownKey === null) unknownKey = key;
        break;
    }
  }

  if (version !== PROTOCOL_VERSION) return { ok: false, reason: 'unsupported protocol version' };
  if (!isSlot(seat)) return { ok: false, reason: 'invalid seat' };
  if (!isGeneration(generation)) return { ok: false, reason: 'invalid generation' };

  if (kind === 'bot.input') {
    if (keyCount !== 6 || !hasTargetFrame || !hasPad || unknownKey !== null) {
      return { ok: false, reason: 'bot.input must have exact envelope fields' };
    }
    if (!isFrameIndex(targetFrame)) return { ok: false, reason: 'invalid targetFrame' };
    return { ok: true, kind, seat, generation, targetFrame, rawPad };
  }

  if (kind === 'bot.ready') {
    if (unknownKey !== null) return { ok: false, reason: `unexpected field ${unknownKey} in bot.ready` };
    if (hasTargetFrame) return { ok: false, reason: 'unexpected field targetFrame in bot.ready' };
    if (hasPad) return { ok: false, reason: 'unexpected field pad in bot.ready' };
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

  return { ok: false, reason: 'unknown message kind' };
}
