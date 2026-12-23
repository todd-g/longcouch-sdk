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

const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer === 'function';
const SCHEMA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export const isSlot = (value: UntrustedPayload): value is Slot =>
  value === 0 || value === 1 || value === 2 || value === 3;

export const isFrameIndex = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const isGeneration = (value: UntrustedPayload): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

export const padEquals = (a: Readonly<PadInput>, b: Readonly<PadInput>): boolean =>
  a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly && a.cx === b.cx && a.cy === b.cy;

function isForbiddenKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function isPlainObject(value: UntrustedPayload): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Array.isArray(value)) return false;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return false;
  if (HAS_SHARED_ARRAY_BUFFER && value instanceof SharedArrayBuffer) return false;
  return true;
}

// Reading via the descriptor never invokes a getter or an inherited field.
function field<T extends object>(obj: T, key: string): UntrustedPayload {
  return Object.getOwnPropertyDescriptor(obj, key)?.value;
}

// Exact UTF-8 byte length of JSON.stringify(str) without allocating strings or Uint8Arrays.
function stringJsonBytes(str: string): number {
  const len = str.length;
  let bytes = 2; // quotes
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x20 && c <= 0x7f) {
      bytes += c === 0x22 || c === 0x5c ? 2 : 1;
    } else if (c < 0x20) {
      bytes += c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
    } else if (c < 0x800) {
      bytes += 2;
    } else if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 < len) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
      }
      bytes += 6;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

// Exact UTF-8 byte length of JSON.stringify(n) for finite numbers (with -0 already normalized to 0).
function numberJsonBytes(n: number): number {
  if (n === (n | 0)) {
    if (n === 0) return 1;
    const sign = n < 0 ? 1 : 0;
    const v = n < 0 ? -n : n;
    if (v < 10) return sign + 1;
    if (v < 100) return sign + 2;
    if (v < 1000) return sign + 3;
    if (v < 10000) return sign + 4;
    if (v < 100000) return sign + 5;
    if (v < 1000000) return sign + 6;
    if (v < 10000000) return sign + 7;
    if (v < 100000000) return sign + 8;
    if (v < 1000000000) return sign + 9;
    return sign + 10;
  }
  return String(n).length;
}

function isObservationRecord(value: ObservationValue): value is ObservationRecord {
  return isPlainObject(value);
}

export function isValidSchemaName(schema: UntrustedPayload): schema is string {
  return typeof schema === 'string' && schema.length >= 1 && schema.length <= 64 && SCHEMA_NAME_RE.test(schema);
}

export function isObservationView(view: UntrustedPayload): view is ObservationView {
  return view === 'player' || view === 'public';
}

export function validateControlLimits(raw: UntrustedPayload): ValidationResult<ControlLimits> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'controls must be a plain object' };
  let keyCount = 0;
  for (const key in raw) {
    if (Object.hasOwn(raw, key)) keyCount++;
  }
  if (keyCount !== 5) return { ok: false, reason: 'controls must have exactly 5 fields' };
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
  let topCount = 0;
  for (const key in input) {
    if (Object.hasOwn(input, key)) topCount++;
  }
  if (topCount !== 3) {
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

  const maxDepth = bounds.maxDepth;
  const maxKeysPerObject = bounds.maxKeysPerObject;
  const maxArrayLength = bounds.maxArrayLength;
  const maxStringLength = bounds.maxStringLength;
  const maxNodes = bounds.maxNodes;
  const maxBytes = bounds.maxBytes;

  let nodes = 0;
  // Exact byte length of `{"schema":"<schema>","view":"<view>","fields":<fields>}`:
  // schema and view are validated ASCII without quotes/backslashes.
  let encodedBytes = 33 + schema.length + view.length;
  let failReason = '';
  // Lazy ancestor stack (allocated only if fields contains nested objects/arrays).
  let ancestors: object[] | null = null;

  const cloneValue = (value: UntrustedPayload, depth: number): ObservationValue | typeof VALIDATE_FAIL => {
    nodes += 1;
    if (nodes > maxNodes) {
      failReason = `observation exceeds maxNodes (${maxNodes})`;
      return VALIDATE_FAIL;
    }

    if (value === null) {
      encodedBytes += 4;
      return null;
    }
    const t = typeof value;
    if (t === 'number') {
      if (!Number.isFinite(value as number)) {
        failReason = 'observation contains a non-finite number';
        return VALIDATE_FAIL;
      }
      const norm = Object.is(value, -0) ? 0 : (value as number);
      encodedBytes += numberJsonBytes(norm);
      return norm;
    }
    if (t === 'boolean') {
      encodedBytes += value ? 4 : 5;
      return value as boolean;
    }
    if (t === 'string') {
      if ((value as string).length > maxStringLength) {
        failReason = `observation string exceeds maxStringLength (${maxStringLength})`;
        return VALIDATE_FAIL;
      }
      encodedBytes += stringJsonBytes(value as string);
      return value as string;
    }
    if (t !== 'object') {
      failReason = `observation has unsupported type ${t}`;
      return VALIDATE_FAIL;
    }

    const obj = value as object;
    if (
      ArrayBuffer.isView(obj) ||
      obj instanceof ArrayBuffer ||
      (HAS_SHARED_ARRAY_BUFFER && obj instanceof SharedArrayBuffer)
    ) {
      failReason = 'observation must not contain raw binary or memory buffers';
      return VALIDATE_FAIL;
    }
    if (depth >= maxDepth) {
      failReason = `observation exceeds maxDepth (${maxDepth})`;
      return VALIDATE_FAIL;
    }
    if (depth > 0) {
      if (obj === rawFields || (ancestors !== null && ancestors.includes(obj))) {
        failReason = 'observation contains a circular reference';
        return VALIDATE_FAIL;
      }
    }

    if (Array.isArray(obj)) {
      const len = obj.length;
      if (len > maxArrayLength) {
        failReason = `observation array exceeds maxArrayLength (${maxArrayLength})`;
        return VALIDATE_FAIL;
      }
      if (ancestors === null) ancestors = [rawFields];
      ancestors.push(obj);
      encodedBytes += 2; // []
      if (len > 1) encodedBytes += len - 1; // commas
      try {
        const out = new Array<ObservationValue>(len);
        for (let i = 0; i < len; i++) {
          const desc = Object.getOwnPropertyDescriptor(obj, i);
          if (!desc) {
            failReason = `observation array[${i}] must not be sparse`;
            return VALIDATE_FAIL;
          }
          if (desc.get || desc.set) {
            failReason = `observation array[${i}] must be a data property`;
            return VALIDATE_FAIL;
          }
          const item = cloneValue(desc.value, depth + 1);
          if (item === VALIDATE_FAIL) return VALIDATE_FAIL;
          out[i] = item;
        }
        return Object.freeze(out);
      } finally {
        ancestors.pop();
      }
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      failReason = 'observation value must be a plain object';
      return VALIDATE_FAIL;
    }

    if (depth > 0) {
      if (ancestors === null) ancestors = [rawFields];
      ancestors.push(obj);
    }
    encodedBytes += 2; // {}
    let keyCount = 0;
    try {
      const out: Record<string, ObservationValue> = {};
      for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        keyCount++;
        if (keyCount > maxKeysPerObject) {
          failReason = `observation object exceeds maxKeysPerObject (${maxKeysPerObject})`;
          return VALIDATE_FAIL;
        }
        if (isForbiddenKey(key)) {
          failReason = `observation key ${key} is forbidden`;
          return VALIDATE_FAIL;
        }
        if (key.length > maxStringLength) {
          failReason = 'observation key exceeds maxStringLength';
          return VALIDATE_FAIL;
        }
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc || !('value' in desc)) {
          failReason = `observation.${key} must be a data property`;
          return VALIDATE_FAIL;
        }
        encodedBytes += stringJsonBytes(key) + 1; // "key":
        const entry = cloneValue(desc.value, depth + 1);
        if (entry === VALIDATE_FAIL) return VALIDATE_FAIL;
        out[key] = entry;
      }
      if (keyCount > 1) encodedBytes += keyCount - 1; // commas
      return Object.freeze(out);
    } finally {
      if (depth > 0 && ancestors !== null) ancestors.pop();
    }
  };

  const fields = cloneValue(rawFields, 0);
  if (fields === VALIDATE_FAIL) return { ok: false, reason: failReason };
  if (!isObservationRecord(fields)) return { ok: false, reason: 'observation.fields must be a plain object' };
  if (encodedBytes > maxBytes) {
    return { ok: false, reason: `observation exceeds maxBytes (${encodedBytes} > ${maxBytes})` };
  }
  const observation: BotObservation = Object.freeze({
    schema,
    view,
    fields,
  });
  return { ok: true, value: observation };
}

export function validatePadInput(raw: UntrustedPayload, controls: ControlLimits): ValidationResult<Readonly<PadInput>> {
  if (!isPlainObject(raw)) return { ok: false, reason: 'pad must be a plain object' };
  let keyCount = 0;
  for (const key in raw) {
    if (Object.hasOwn(raw, key)) keyCount++;
  }
  if (keyCount !== 5) return { ok: false, reason: 'pad must contain exactly buttons, lx, ly, cx, cy' };

  const dButtons = Object.getOwnPropertyDescriptor(raw, 'buttons');
  if (!dButtons || !dButtons.enumerable || !('value' in dButtons)) {
    return { ok: false, reason: 'pad.buttons missing or accessor' };
  }
  const dLx = Object.getOwnPropertyDescriptor(raw, 'lx');
  if (!dLx || !dLx.enumerable || !('value' in dLx)) {
    return { ok: false, reason: 'pad.lx missing or accessor' };
  }
  const dLy = Object.getOwnPropertyDescriptor(raw, 'ly');
  if (!dLy || !dLy.enumerable || !('value' in dLy)) {
    return { ok: false, reason: 'pad.ly missing or accessor' };
  }
  const dCx = Object.getOwnPropertyDescriptor(raw, 'cx');
  if (!dCx || !dCx.enumerable || !('value' in dCx)) {
    return { ok: false, reason: 'pad.cx missing or accessor' };
  }
  const dCy = Object.getOwnPropertyDescriptor(raw, 'cy');
  if (!dCy || !dCy.enumerable || !('value' in dCy)) {
    return { ok: false, reason: 'pad.cy missing or accessor' };
  }

  const buttons = dButtons.value;
  const lx = dLx.value;
  const ly = dLy.value;
  const cx = dCx.value;
  const cy = dCy.value;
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
  let keyCount = 0;

  for (const key in raw) {
    if (!Object.hasOwn(raw, key)) continue;
    keyCount++;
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
