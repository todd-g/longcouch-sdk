// Internal fast-path wire decoder for provider.mts on the live bot.input hot path.
// Not part of the public @longcouch/sdk/bots API surface.
// Preserves full getter-free property inspection security; any non-happy-path payload
// returns UNMATCHED_BOT_INPUT / null so provider.mts falls back to parseBotEnvelope +
// validatePadInput for exact error classification.
import type {
  BotObservation,
  BotStepReply,
  ControlLimits,
  ObservationBounds,
  ObservationRecord,
  ObservationValue,
  ObservationView,
  PadInput,
  Slot,
  ValidationResult,
} from './protocol.mts';
import {
  CAN_FAST_INSPECT,
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  TRUSTED_FROZEN_PADS,
  freezeIntPadValues,
  freezePadValues,
  freezeTrustedBotPad,
  isProxyFn,
  lastTrustedBotReply,
  lastTrustedPad,
  lookupGetterFn,
  setLastTrustedBotReply,
} from './inspect-internal.mts';

export { freezePadValues, freezeTrustedBotPad };

export const UNMATCHED_BOT_INPUT: unique symbol = Symbol('unmatched-bot-input');

const encoder = new TextEncoder();
const HAS_SHARED_ARRAY_BUFFER = typeof SharedArrayBuffer === 'function';
const gOPD = Object.getOwnPropertyDescriptor;
const gOPN = Object.getOwnPropertyNames;
const gOPS = Object.getOwnPropertySymbols;
const hasOwnProp = Object.prototype.hasOwnProperty;
const EMPTY_FROZEN_ARRAY: readonly ObservationValue[] = Object.freeze([]);
const VALIDATE_FAIL = Symbol('validate-fail');
const VALIDATE_BAIL = Symbol('validate-bail');

function isForbiddenKey(key: string): boolean {
  const n = key.length;
  if (n !== 9 && n !== 11) return false;
  return key === '__proto__' || key === 'prototype' || key === 'constructor';
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  return true;
}

/**
 * Constructs an immutable, frozen `bot.input` reply from a trusted in-process bot handler
 * (e.g. lane-pilot) so `extractMatchingBotInputRawPad` can skip per-property descriptor
 * allocations while still enforcing exact seat, generation, targetFrame, and pad bounds.
 */
export function createTrustedBotInputReply(
  seat: Slot,
  generation: number,
  targetFrame: number,
  pad: Readonly<PadInput>,
): BotStepReply {
  const reply: BotStepReply = Object.freeze({
    version: PROTOCOL_VERSION,
    kind: 'bot.input' as const,
    seat,
    generation,
    targetFrame,
    pad,
  });
  setLastTrustedBotReply(reply);
  return reply;
}

interface FailSegmentNode {
  readonly seg: string | number;
  readonly next: FailSegmentNode | null;
}

interface ObservationWalkState {
  nodes: number;
  upperBoundBytes: number;
  failMessage: string;
  failAbsolute: boolean;
  failSegments: FailSegmentNode | null;
  readonly ancestors: (object | undefined)[];
  ancestorLen: number;
  rawFields: object;
  maxDepth: number;
  maxKeysPerObject: number;
  maxArrayLength: number;
  maxStringLength: number;
  maxNodes: number;
  protoClean: boolean;
}

const SHARED_WALK_STATE: ObservationWalkState = {
  nodes: 0,
  upperBoundBytes: 0,
  failMessage: '',
  failAbsolute: false,
  failSegments: null,
  // Pre-populated via Array.from (CreateDataProperty) so Array.prototype[idx] accessors can never interfere.
  ancestors: Array.from({ length: 8 }),
  ancestorLen: 0,
  rawFields: NEUTRAL_PAD,
  maxDepth: 0,
  maxKeysPerObject: 0,
  maxArrayLength: 0,
  maxStringLength: 0,
  maxNodes: 0,
  protoClean: false,
};
let sharedWalkInUse = false;

function pushAncestor(st: ObservationWalkState, obj: object): void {
  const idx = st.ancestorLen;
  if (idx < st.ancestors.length) {
    st.ancestors[idx] = obj;
  } else {
    Object.defineProperty(st.ancestors, idx, { value: obj, writable: true, enumerable: true, configurable: true });
  }
  st.ancestorLen = idx + 1;
}

function popAncestor(st: ObservationWalkState): void {
  const idx = st.ancestorLen - 1;
  st.ancestorLen = idx;
  st.ancestors[idx] = undefined;
}

function hasAncestor(st: ObservationWalkState, obj: object): boolean {
  const len = st.ancestorLen;
  const arr = st.ancestors;
  for (let i = 0; i < len; i++) {
    if (arr[i] === obj) return true;
  }
  return false;
}

function failAt(st: ObservationWalkState, message: string, segment?: string | number): typeof VALIDATE_FAIL {
  st.failMessage = message;
  st.failAbsolute = false;
  st.failSegments = segment === undefined ? null : { seg: segment, next: null };
  return VALIDATE_FAIL;
}

function failAbsolute(st: ObservationWalkState, reason: string): typeof VALIDATE_FAIL {
  st.failMessage = reason;
  st.failAbsolute = true;
  st.failSegments = null;
  return VALIDATE_FAIL;
}

function pushFailSegment(st: ObservationWalkState, seg: string | number): void {
  if (!st.failAbsolute) {
    st.failSegments = { seg, next: st.failSegments };
  }
}

function formatRootFailure(st: ObservationWalkState): string {
  if (st.failAbsolute) return st.failMessage;
  let path = 'fields';
  for (let node = st.failSegments; node !== null; node = node.next) {
    const seg = node.seg;
    path += typeof seg === 'number' ? `[${seg}]` : `.${seg}`;
  }
  return `${path} ${st.failMessage}`;
}

function formatWalkFailure(st: ObservationWalkState, topKey: string): string {
  if (st.failAbsolute) return st.failMessage;
  let path = `fields.${topKey}`;
  for (let node = st.failSegments; node !== null; node = node.next) {
    const seg = node.seg;
    path += typeof seg === 'number' ? `[${seg}]` : `.${seg}`;
  }
  return `${path} ${st.failMessage}`;
}

function clonePlainObjectBody(
  obj: object,
  keys: readonly string[],
  depth: number,
  st: ObservationWalkState,
): ObservationRecord | typeof VALIDATE_FAIL {
  const len = keys.length;
  const maxNodes = st.maxNodes;
  const maxStringLength = st.maxStringLength;
  let nodes = st.nodes;
  let upperBoundBytes = st.upperBoundBytes;
  const out: Record<string, ObservationValue> = {};
  for (let i = 0; i < len; i++) {
    const key = keys[i]!;
    if (isForbiddenKey(key)) return failAt(st, 'is forbidden', key);
    if (key.length > maxStringLength) return failAt(st, 'key exceeds maxStringLength');
    const desc = gOPD(obj, key);
    if (!desc || !Object.hasOwn(desc, 'value')) return failAt(st, 'must be a data property', key);
    upperBoundBytes += 4 + key.length * 6;
    const v = desc.value;
    const t = typeof v;
    if (t === 'number') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if (!Number.isFinite(v as number)) return failAt(st, 'must be a finite number', key);
      upperBoundBytes += 26;
      out[key] = v === 0 ? 0 : (v as number);
    } else if (t === 'boolean') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += v ? 4 : 5;
      out[key] = v as boolean;
    } else if (t === 'string') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if ((v as string).length > maxStringLength) {
        return failAt(st, `exceeds maxStringLength (${maxStringLength})`, key);
      }
      upperBoundBytes += 2 + (v as string).length * 6;
      out[key] = v as string;
    } else if (v === null) {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += 4;
      out[key] = null;
    } else {
      st.nodes = nodes;
      st.upperBoundBytes = upperBoundBytes;
      const entry = cloneObservationValue(v, depth + 1, st);
      if (entry === VALIDATE_FAIL) {
        pushFailSegment(st, key);
        return VALIDATE_FAIL;
      }
      nodes = st.nodes;
      upperBoundBytes = st.upperBoundBytes;
      out[key] = entry;
    }
  }
  st.nodes = nodes;
  st.upperBoundBytes = upperBoundBytes;
  return Object.freeze(out);
}

// Compact spread-clone shared by both validateObservation() and validateObservationDirect().
// Validates all own enumerable data properties BEFORE copying so `{ ...obj }` never invokes any
// getter or Symbol accessor and snapshots `out` before any child recursion so child Proxies cannot
// mutate `obj`. Bails to the exact depth-first slow path on any error, Symbol, non-enumerable key,
// or >32 keys, keeping bytecode minimal for rapid TurboFan tier-up.
function clonePlainObjectSpreadFast(
  obj: object,
  depth: number,
  st: ObservationWalkState,
): ObservationRecord | typeof VALIDATE_FAIL | typeof VALIDATE_BAIL {
  const names = gOPN(obj);
  const len = names.length;
  if (len > 32 || len > st.maxKeysPerObject) return VALIDATE_BAIL;
  const maxNodes = st.maxNodes;
  const maxStringLength = st.maxStringLength;
  const startNodes = st.nodes;
  let upperBoundBytes = st.upperBoundBytes + 2; // {}
  let nestedMask = 0;
  let hasNegZero = false;

  for (let i = 0; i < len; i++) {
    const key = names[i]!;
    if (isForbiddenKey(key) || key.length > maxStringLength) return VALIDATE_BAIL;
    const desc = gOPD(obj, key);
    if (!desc || !desc.enumerable || desc.writable === undefined) return VALIDATE_BAIL;
    upperBoundBytes += 4 + key.length * 6;
    const v = desc.value;
    const t = typeof v;
    if (t === 'number') {
      if (!Number.isFinite(v as number)) return VALIDATE_BAIL;
      if (v === 0 && 1 / (v as number) < 0) hasNegZero = true;
      upperBoundBytes += 26;
    } else if (t === 'boolean') {
      upperBoundBytes += v ? 4 : 5;
    } else if (t === 'string') {
      if ((v as string).length > maxStringLength) return VALIDATE_BAIL;
      upperBoundBytes += 2 + (v as string).length * 6;
    } else if (v === null) {
      upperBoundBytes += 4;
    } else if (t === 'object') {
      nestedMask |= 1 << i;
    } else {
      return VALIDATE_BAIL;
    }
  }

  if (gOPS(obj).length !== 0) return VALIDATE_BAIL;
  const out = { ...(obj as Record<string, ObservationValue>) };
  if (hasNegZero) {
    for (let i = 0; i < len; i++) {
      if ((nestedMask & (1 << i)) === 0) {
        const key = names[i]!;
        if (out[key] === 0) out[key] = 0;
      }
    }
  }

  if (nestedMask === 0) {
    const endNodes = startNodes + len;
    if (endNodes > maxNodes) return VALIDATE_BAIL;
    st.nodes = endNodes;
    st.upperBoundBytes = upperBoundBytes;
    return Object.freeze(out);
  }

  let nodes = startNodes;
  st.upperBoundBytes = upperBoundBytes;
  if (depth > 0) pushAncestor(st, obj);
  let cursor = 0;
  let mask = nestedMask;
  while (mask !== 0) {
    const bit = mask & -mask;
    const idx = 31 - Math.clz32(bit);
    mask ^= bit;
    nodes += idx - cursor;
    if (nodes > maxNodes) {
      if (depth > 0) popAncestor(st);
      return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
    }
    st.nodes = nodes;
    const key = names[idx]!;
    const entry = cloneNestedObjectOrArray(out[key] as object, depth + 1, st);
    if (entry === VALIDATE_FAIL) {
      if (depth > 0) popAncestor(st);
      pushFailSegment(st, key);
      return VALIDATE_FAIL;
    }
    nodes = st.nodes;
    out[key] = entry;
    cursor = idx + 1;
  }
  if (depth > 0) popAncestor(st);
  nodes += len - cursor;
  if (nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
  st.nodes = nodes;
  return Object.freeze(out);
}

function clonePlainObject(
  obj: object,
  depth: number,
  st: ObservationWalkState,
): ObservationRecord | typeof VALIDATE_FAIL {
  const prevNodes = st.nodes;
  const nextNodes = prevNodes + 1;
  if (nextNodes > st.maxNodes) {
    return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
  }
  st.nodes = nextNodes;
  if (CAN_FAST_INSPECT) {
    if (isProxyFn!(obj)) {
      st.protoClean = false;
    } else if (st.protoClean) {
      const prevBytes = st.upperBoundBytes;
      const fast = clonePlainObjectSpreadFast(obj, depth, st);
      if (fast !== VALIDATE_BAIL) return fast;
      st.nodes = nextNodes;
      st.upperBoundBytes = prevBytes;
    }
  }
  const keys = Object.keys(obj);
  if (keys.length > st.maxKeysPerObject) {
    return failAt(st, `exceeds maxKeysPerObject (${st.maxKeysPerObject})`);
  }
  st.upperBoundBytes += 2;
  pushAncestor(st, obj);
  const res = clonePlainObjectBody(obj, keys, depth, st);
  popAncestor(st);
  return res;
}

function cloneArrayFast(
  obj: readonly unknown[],
  len: number,
  depth: number,
  st: ObservationWalkState,
): readonly ObservationValue[] | typeof VALIDATE_FAIL {
  const out = new Array<ObservationValue>(len);
  const maxNodes = st.maxNodes;
  const maxStringLength = st.maxStringLength;
  let nodes = st.nodes;
  let upperBoundBytes = st.upperBoundBytes;
  for (let i = 0; i < len; i++) {
    if (!hasOwnProp.call(obj, i)) return failAt(st, 'must not be sparse', i);
    if (lookupGetterFn!.call(obj, i) !== undefined) return failAt(st, 'must be a data property', i);
    const v = obj[i];
    const vt = typeof v;
    if (vt === 'number') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if (!Number.isFinite(v as number)) return failAt(st, 'must be a finite number', i);
      upperBoundBytes += 26;
      out[i] = v === 0 ? 0 : (v as number);
    } else if (vt === 'boolean') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += v ? 4 : 5;
      out[i] = v as boolean;
    } else if (vt === 'string') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if ((v as string).length > maxStringLength) {
        return failAt(st, `exceeds maxStringLength (${maxStringLength})`, i);
      }
      upperBoundBytes += 2 + (v as string).length * 6;
      out[i] = v as string;
    } else if (v === null) {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += 4;
      out[i] = null;
    } else if (vt === 'object') {
      st.nodes = nodes;
      st.upperBoundBytes = upperBoundBytes;
      const item = cloneNestedObjectOrArray(v as object, depth + 1, st);
      if (item === VALIDATE_FAIL) {
        pushFailSegment(st, i);
        return VALIDATE_FAIL;
      }
      nodes = st.nodes;
      upperBoundBytes = st.upperBoundBytes;
      out[i] = item;
    } else {
      if (v === undefined) {
        const desc = gOPD(obj, i);
        if (desc && !Object.hasOwn(desc, 'value')) return failAt(st, 'must be a data property', i);
      }
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      return failAt(st, `has unsupported type ${vt}`, i);
    }
  }
  st.nodes = nodes;
  st.upperBoundBytes = upperBoundBytes;
  return Object.freeze(out);
}

function cloneArraySlow(
  obj: readonly unknown[],
  len: number,
  depth: number,
  st: ObservationWalkState,
): readonly ObservationValue[] | typeof VALIDATE_FAIL {
  const out = new Array<ObservationValue>(len);
  const maxNodes = st.maxNodes;
  const maxStringLength = st.maxStringLength;
  let nodes = st.nodes;
  let upperBoundBytes = st.upperBoundBytes;
  for (let i = 0; i < len; i++) {
    const desc = gOPD(obj, i);
    if (!desc) return failAt(st, 'must not be sparse', i);
    if (!Object.hasOwn(desc, 'value')) return failAt(st, 'must be a data property', i);
    const v = desc.value;
    const vt = typeof v;
    if (vt === 'number') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if (!Number.isFinite(v as number)) return failAt(st, 'must be a finite number', i);
      upperBoundBytes += 26;
      out[i] = v === 0 ? 0 : (v as number);
    } else if (vt === 'boolean') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += v ? 4 : 5;
      out[i] = v as boolean;
    } else if (vt === 'string') {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      if ((v as string).length > maxStringLength) {
        return failAt(st, `exceeds maxStringLength (${maxStringLength})`, i);
      }
      upperBoundBytes += 2 + (v as string).length * 6;
      out[i] = v as string;
    } else if (v === null) {
      if (++nodes > maxNodes) return failAbsolute(st, `observation exceeds maxNodes (${maxNodes})`);
      upperBoundBytes += 4;
      out[i] = null;
    } else {
      st.nodes = nodes;
      st.upperBoundBytes = upperBoundBytes;
      const item = cloneObservationValue(v, depth + 1, st);
      if (item === VALIDATE_FAIL) {
        pushFailSegment(st, i);
        return VALIDATE_FAIL;
      }
      nodes = st.nodes;
      upperBoundBytes = st.upperBoundBytes;
      out[i] = item;
    }
  }
  st.nodes = nodes;
  st.upperBoundBytes = upperBoundBytes;
  return Object.freeze(out);
}

function cloneNestedObjectOrArray(
  obj: object,
  depth: number,
  st: ObservationWalkState,
): ObservationValue | typeof VALIDATE_FAIL {
  if (Array.isArray(obj)) {
    if (depth >= st.maxDepth) {
      return failAt(st, `exceeds maxDepth (${st.maxDepth})`);
    }
    if (hasAncestor(st, obj)) {
      return failAt(st, 'contains a circular reference');
    }
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    const len = obj.length;
    if (len > st.maxArrayLength) {
      return failAt(st, `exceeds maxArrayLength (${st.maxArrayLength})`);
    }
    if (len === 0) {
      st.upperBoundBytes += 2;
      return EMPTY_FROZEN_ARRAY;
    }
    pushAncestor(st, obj);
    st.upperBoundBytes += 2 + len;
    const arr = obj as readonly unknown[];
    const arrIsProxy = CAN_FAST_INSPECT && isProxyFn!(obj);
    if (arrIsProxy) st.protoClean = false;
    const res =
      CAN_FAST_INSPECT && !arrIsProxy && Object.getPrototypeOf(obj) === Array.prototype
        ? cloneArrayFast(arr, len, depth, st)
        : cloneArraySlow(arr, len, depth, st);
    popAncestor(st);
    return res;
  }

  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) {
    if (
      ArrayBuffer.isView(obj) ||
      obj instanceof ArrayBuffer ||
      (HAS_SHARED_ARRAY_BUFFER && obj instanceof SharedArrayBuffer)
    ) {
      return failAt(st, 'must not contain raw binary or memory buffers');
    }
    return failAt(st, 'must be a plain object');
  }
  if (ArrayBuffer.isView(obj)) {
    return failAt(st, 'must not contain raw binary or memory buffers');
  }
  if (depth >= st.maxDepth) {
    return failAt(st, `exceeds maxDepth (${st.maxDepth})`);
  }
  if (obj === st.rawFields || hasAncestor(st, obj)) {
    return failAt(st, 'contains a circular reference');
  }

  return clonePlainObject(obj, depth, st);
}

function cloneObservationValue(
  value: unknown,
  depth: number,
  st: ObservationWalkState,
): ObservationValue | typeof VALIDATE_FAIL {
  const t = typeof value;
  if (t === 'number') {
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    if (!Number.isFinite(value as number)) {
      return failAt(st, 'must be a finite number');
    }
    st.upperBoundBytes += 26;
    return value === 0 ? 0 : (value as number);
  }
  if (t === 'boolean') {
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    st.upperBoundBytes += value ? 4 : 5;
    return value as boolean;
  }
  if (t === 'string') {
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    const s = value as string;
    if (s.length > st.maxStringLength) {
      return failAt(st, `exceeds maxStringLength (${st.maxStringLength})`);
    }
    st.upperBoundBytes += 2 + s.length * 6;
    return s;
  }
  if (value === null) {
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    st.upperBoundBytes += 4;
    return null;
  }
  if (t !== 'object') {
    if (++st.nodes > st.maxNodes) {
      return failAbsolute(st, `observation exceeds maxNodes (${st.maxNodes})`);
    }
    return failAt(st, `has unsupported type ${t}`);
  }
  return cloneNestedObjectOrArray(value as object, depth, st);
}

function initSharedWalkState(
  rawFields: object,
  nodes: number,
  upperBoundBytes: number,
  bounds: ObservationBounds,
  protoClean: boolean,
): ObservationWalkState {
  const st = SHARED_WALK_STATE;
  st.nodes = nodes;
  st.upperBoundBytes = upperBoundBytes;
  st.failMessage = '';
  st.failAbsolute = false;
  st.failSegments = null;
  st.ancestors[0] = rawFields;
  st.ancestorLen = 1;
  st.rawFields = rawFields;
  st.maxDepth = bounds.maxDepth;
  st.maxKeysPerObject = bounds.maxKeysPerObject;
  st.maxArrayLength = bounds.maxArrayLength;
  st.maxStringLength = bounds.maxStringLength;
  st.maxNodes = bounds.maxNodes;
  st.protoClean = protoClean;
  return st;
}

function allocWalkState(
  rawFields: object,
  nodes: number,
  upperBoundBytes: number,
  bounds: ObservationBounds,
  protoClean: boolean,
): ObservationWalkState {
  return {
    nodes,
    upperBoundBytes,
    failMessage: '',
    failAbsolute: false,
    failSegments: null,
    ancestors: [rawFields],
    ancestorLen: 1,
    rawFields,
    maxDepth: bounds.maxDepth,
    maxKeysPerObject: bounds.maxKeysPerObject,
    maxArrayLength: bounds.maxArrayLength,
    maxStringLength: bounds.maxStringLength,
    maxNodes: bounds.maxNodes,
    protoClean,
  };
}

function releaseSharedWalkState(): void {
  const prevLen = SHARED_WALK_STATE.ancestorLen;
  SHARED_WALK_STATE.ancestorLen = 0;
  SHARED_WALK_STATE.rawFields = NEUTRAL_PAD;
  SHARED_WALK_STATE.failSegments = null;
  sharedWalkInUse = false;
  for (let i = 0; i < prevLen; i++) SHARED_WALK_STATE.ancestors[i] = undefined;
}

function validateFieldsSlow(
  schema: string,
  view: ObservationView,
  rawFields: object,
  baseBytes: number,
  bounds: ObservationBounds,
): ValidationResult<BotObservation> {
  const maxKeysPerObject = bounds.maxKeysPerObject;
  const maxStringLength = bounds.maxStringLength;
  const maxNodes = bounds.maxNodes;
  let nodes = 1;
  const keys = Object.keys(rawFields);
  const len = keys.length;
  if (len > maxKeysPerObject) {
    return { ok: false, reason: `fields exceeds maxKeysPerObject (${maxKeysPerObject})` };
  }

  let upperBoundBytes = baseBytes;
  let st: ObservationWalkState | null = null;
  let usingShared = false;
  const out: Record<string, ObservationValue> = {};

  try {
    for (let i = 0; i < len; i++) {
      const key = keys[i]!;
      if (isForbiddenKey(key)) return { ok: false, reason: `fields.${key} is forbidden` };
      if (key.length > maxStringLength) return { ok: false, reason: 'fields key exceeds maxStringLength' };
      const desc = gOPD(rawFields, key);
      if (!desc || !Object.hasOwn(desc, 'value')) return { ok: false, reason: `fields.${key} must be a data property` };
      upperBoundBytes += 4 + key.length * 6;
      const v = desc.value;
      const t = typeof v;
      if (t === 'number') {
        if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
        if (!Number.isFinite(v as number)) return { ok: false, reason: `fields.${key} must be a finite number` };
        upperBoundBytes += 26;
        out[key] = v === 0 ? 0 : (v as number);
      } else if (t === 'boolean') {
        if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
        upperBoundBytes += v ? 4 : 5;
        out[key] = v as boolean;
      } else if (t === 'string') {
        if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
        if ((v as string).length > maxStringLength) {
          return { ok: false, reason: `fields.${key} exceeds maxStringLength (${maxStringLength})` };
        }
        upperBoundBytes += 2 + (v as string).length * 6;
        out[key] = v as string;
      } else if (v === null) {
        if (++nodes > maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${maxNodes})` };
        upperBoundBytes += 4;
        out[key] = null;
      } else {
        if (st === null) {
          const protoClean = CAN_FAST_INSPECT && !Object.hasOwn(Object.prototype, 'writable');
          if (!sharedWalkInUse) {
            sharedWalkInUse = true;
            usingShared = true;
            st = initSharedWalkState(rawFields, nodes, upperBoundBytes, bounds, protoClean);
          } else {
            st = allocWalkState(rawFields, nodes, upperBoundBytes, bounds, protoClean);
          }
        } else {
          st.nodes = nodes;
          st.upperBoundBytes = upperBoundBytes;
        }
        const entry = cloneObservationValue(v, 1, st);
        if (entry === VALIDATE_FAIL) return { ok: false, reason: formatWalkFailure(st, key) };
        nodes = st.nodes;
        upperBoundBytes = st.upperBoundBytes;
        out[key] = entry;
      }
    }
  } finally {
    if (usingShared) releaseSharedWalkState();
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

export function validateObservationFields(
  schema: string,
  view: ObservationView,
  rawFields: object,
  bounds: ObservationBounds,
): ValidationResult<BotObservation> {
  if (1 > bounds.maxNodes) return { ok: false, reason: `observation exceeds maxNodes (${bounds.maxNodes})` };
  const baseBytes = 33 + schema.length + view.length; // +2 added by clonePlainObjectSpreadFast for `{}`

  if (CAN_FAST_INSPECT && !isProxyFn!(rawFields) && !Object.hasOwn(Object.prototype, 'writable')) {
    let usingShared = false;
    let st: ObservationWalkState;
    if (!sharedWalkInUse) {
      sharedWalkInUse = true;
      usingShared = true;
      st = initSharedWalkState(rawFields, 1, baseBytes, bounds, true);
    } else {
      st = allocWalkState(rawFields, 1, baseBytes, bounds, true);
    }
    let fields: ObservationRecord | typeof VALIDATE_FAIL | typeof VALIDATE_BAIL;
    let upperBoundBytes = 0;
    try {
      fields = clonePlainObjectSpreadFast(rawFields, 0, st);
      if (fields === VALIDATE_FAIL) return { ok: false, reason: formatRootFailure(st) };
      upperBoundBytes = st.upperBoundBytes;
    } finally {
      if (usingShared) releaseSharedWalkState();
    }
    if (fields !== VALIDATE_BAIL) {
      const observation: BotObservation = Object.freeze({ schema, view, fields });
      if (upperBoundBytes > bounds.maxBytes) {
        const encodedBytes = encoder.encode(JSON.stringify(observation)).byteLength;
        if (encodedBytes > bounds.maxBytes) {
          return { ok: false, reason: `observation exceeds maxBytes (${encodedBytes} > ${bounds.maxBytes})` };
        }
      }
      return { ok: true, value: observation };
    }
  }

  return validateFieldsSlow(schema, view, rawFields, baseBytes + 2, bounds);
}

/**
 * Zero-wrapper fast-path observation validator for observations matching a seat's
 * already-validated `expectedSchema` and `expectedView`. Shares `clonePlainObjectSpreadFast`
 * with `validateObservation()` so both callers warm and execute one unified TurboFan path.
 * Returns the frozen cloned BotObservation on the happy path, or `null` on any mismatch,
 * byte-limit boundary, edge case, or validation failure so the caller runs full `validateObservation()`.
 */
export function validateObservationDirect(
  input: unknown,
  expectedSchema: string,
  expectedView: ObservationView,
  bounds: ObservationBounds,
): BotObservation | null {
  if (
    !CAN_FAST_INSPECT ||
    Object.hasOwn(Object.prototype, 'writable') ||
    typeof input !== 'object' ||
    input === null ||
    isProxyFn!(input) ||
    !isPlainObject(input)
  ) {
    return null;
  }
  if (gOPN(input).length !== 3) return null;
  const dSchema = gOPD(input, 'schema');
  const dView = gOPD(input, 'view');
  const dFields = gOPD(input, 'fields');
  if (
    !dSchema ||
    !dView ||
    !dFields ||
    !dSchema.enumerable ||
    !dView.enumerable ||
    !dFields.enumerable ||
    dSchema.writable === undefined ||
    dView.writable === undefined ||
    dFields.writable === undefined
  ) {
    return null;
  }
  if (dSchema.value !== expectedSchema || dView.value !== expectedView) return null;
  const rawFields = dFields.value;
  if (typeof rawFields !== 'object' || rawFields === null || isProxyFn!(rawFields) || !isPlainObject(rawFields)) {
    return null;
  }

  const names = gOPN(rawFields);
  const len = names.length;
  if (len > 32 || len > bounds.maxKeysPerObject || 1 + len > bounds.maxNodes) return null;
  const maxStringLength = bounds.maxStringLength;
  let upperBoundBytes = 35 + expectedSchema.length + expectedView.length;
  let hasNegZero = false;

  for (let i = 0; i < len; i++) {
    const key = names[i]!;
    if (isForbiddenKey(key) || key.length > maxStringLength) return null;
    const desc = gOPD(rawFields, key);
    if (!desc || !desc.enumerable || desc.writable === undefined) return null;
    upperBoundBytes += 4 + key.length * 6;
    const v = desc.value;
    const t = typeof v;
    if (t === 'number') {
      if (!Number.isFinite(v as number)) return null;
      if (v === 0 && 1 / (v as number) < 0) hasNegZero = true;
      upperBoundBytes += 26;
    } else if (t === 'boolean') {
      upperBoundBytes += v ? 4 : 5;
    } else if (t === 'string') {
      if ((v as string).length > maxStringLength) return null;
      upperBoundBytes += 2 + (v as string).length * 6;
    } else if (v === null) {
      upperBoundBytes += 4;
    } else {
      return null;
    }
  }

  if (upperBoundBytes > bounds.maxBytes) return null;
  if (gOPS(rawFields).length !== 0) return null;
  const out = { ...(rawFields as Record<string, ObservationValue>) };
  if (hasNegZero) {
    for (let i = 0; i < len; i++) {
      const key = names[i]!;
      if (out[key] === 0) out[key] = 0;
    }
  }
  return Object.freeze({
    schema: expectedSchema,
    view: expectedView,
    fields: Object.freeze(out),
  });
}

/**
 * Extracts `raw.pad` from a happy-path `bot.input` envelope that matches the
 * expected seat, generation, and targetFrame without allocating a ParsedBotEnvelope.
 * Returns UNMATCHED_BOT_INPUT for any non-matching or non-`bot.input` envelope.
 */
export function extractMatchingBotInputRawPad(
  raw: unknown,
  expectedSeat: Slot,
  expectedGeneration: number,
  expectedTargetFrame: number,
): unknown {
  if (raw === lastTrustedBotReply && raw !== null) {
    const r = raw as BotStepReply;
    if (r.seat === expectedSeat && r.generation === expectedGeneration && r.targetFrame === expectedTargetFrame) {
      return r.pad;
    }
    return UNMATCHED_BOT_INPUT;
  }
  if (typeof raw !== 'object' || raw === null) return UNMATCHED_BOT_INPUT;
  if (CAN_FAST_INSPECT && isProxyFn!(raw)) return UNMATCHED_BOT_INPUT;
  if (!isPlainObject(raw)) return UNMATCHED_BOT_INPUT;
  if (CAN_FAST_INSPECT) {
    if (Object.hasOwn(Object.prototype, 'writable')) return UNMATCHED_BOT_INPUT;
    if (gOPN(raw).length !== 6 && Object.keys(raw).length !== 6) return UNMATCHED_BOT_INPUT;
    const dKind = gOPD(raw, 'kind');
    if (!dKind || !dKind.enumerable || dKind.writable === undefined || dKind.value !== 'bot.input') {
      return UNMATCHED_BOT_INPUT;
    }
    const dVer = gOPD(raw, 'version');
    if (!dVer || !dVer.enumerable || dVer.writable === undefined || dVer.value !== PROTOCOL_VERSION) {
      return UNMATCHED_BOT_INPUT;
    }
    const dSeat = gOPD(raw, 'seat');
    if (!dSeat || !dSeat.enumerable || dSeat.writable === undefined || dSeat.value !== expectedSeat) {
      return UNMATCHED_BOT_INPUT;
    }
    const dGen = gOPD(raw, 'generation');
    if (!dGen || !dGen.enumerable || dGen.writable === undefined || dGen.value !== expectedGeneration) {
      return UNMATCHED_BOT_INPUT;
    }
    const dTf = gOPD(raw, 'targetFrame');
    if (!dTf || !dTf.enumerable || dTf.writable === undefined || dTf.value !== expectedTargetFrame) {
      return UNMATCHED_BOT_INPUT;
    }
    const dPad = gOPD(raw, 'pad');
    if (!dPad || !dPad.enumerable || dPad.writable === undefined) return UNMATCHED_BOT_INPUT;
    return dPad.value;
  }
  if (Object.keys(raw).length !== 6) return UNMATCHED_BOT_INPUT;
  const dKind = gOPD(raw, 'kind');
  if (!dKind || !dKind.enumerable || !Object.hasOwn(dKind, 'value') || dKind.value !== 'bot.input') {
    return UNMATCHED_BOT_INPUT;
  }
  const dVer = gOPD(raw, 'version');
  if (!dVer || !dVer.enumerable || !Object.hasOwn(dVer, 'value') || dVer.value !== PROTOCOL_VERSION) {
    return UNMATCHED_BOT_INPUT;
  }
  const dSeat = gOPD(raw, 'seat');
  if (!dSeat || !dSeat.enumerable || !Object.hasOwn(dSeat, 'value') || dSeat.value !== expectedSeat) {
    return UNMATCHED_BOT_INPUT;
  }
  const dGen = gOPD(raw, 'generation');
  if (!dGen || !dGen.enumerable || !Object.hasOwn(dGen, 'value') || dGen.value !== expectedGeneration) {
    return UNMATCHED_BOT_INPUT;
  }
  const dTf = gOPD(raw, 'targetFrame');
  if (!dTf || !dTf.enumerable || !Object.hasOwn(dTf, 'value') || dTf.value !== expectedTargetFrame) {
    return UNMATCHED_BOT_INPUT;
  }
  const dPad = gOPD(raw, 'pad');
  if (!dPad || !dPad.enumerable || !Object.hasOwn(dPad, 'value')) return UNMATCHED_BOT_INPUT;
  return dPad.value;
}

function checkPadValues(
  buttons: unknown,
  lx: unknown,
  ly: unknown,
  cx: unknown,
  cy: unknown,
  controls: ControlLimits,
): Readonly<PadInput> | null {
  if (
    typeof buttons !== 'number' ||
    typeof lx !== 'number' ||
    typeof ly !== 'number' ||
    typeof cx !== 'number' ||
    typeof cy !== 'number'
  ) {
    return null;
  }
  if (
    (buttons >>> 0) !== buttons ||
    (lx | 0) !== lx ||
    (ly | 0) !== ly ||
    (cx | 0) !== cx ||
    (cy | 0) !== cy
  ) {
    return null;
  }
  if (((buttons & controls.buttonMask) >>> 0) !== buttons) return null;
  if (lx < controls.stickMin || lx > controls.stickMax || ly < controls.stickMin || ly > controls.stickMax) {
    return null;
  }
  if (cx < controls.cStickMin || cx > controls.cStickMax || cy < controls.cStickMin || cy > controls.cStickMax) {
    return null;
  }
  return freezeIntPadValues(
    buttons === 0 ? 0 : buttons,
    lx === 0 ? 0 : lx,
    ly === 0 ? 0 : ly,
    cx === 0 ? 0 : cx,
    cy === 0 ? 0 : cy,
  );
}

/**
 * Validates an untrusted pad object without allocating a ValidationResult wrapper.
 * Returns a frozen PadInput when valid, or null so the caller can invoke
 * validatePadInput() for the exact failure reason.
 */
export function validatePadDirect(rawPad: unknown, controls: ControlLimits): Readonly<PadInput> | null {
  if (rawPad === NEUTRAL_PAD) return NEUTRAL_PAD;
  if (
    rawPad === lastTrustedPad ||
    (typeof rawPad === 'object' && rawPad !== null && TRUSTED_FROZEN_PADS.has(rawPad as Readonly<PadInput>))
  ) {
    if (rawPad === null) return null;
    const p = rawPad as Readonly<PadInput>;
    if (((p.buttons & controls.buttonMask) >>> 0) !== p.buttons) return null;
    if (
      !(
        p.lx >= controls.stickMin &&
        p.lx <= controls.stickMax &&
        p.ly >= controls.stickMin &&
        p.ly <= controls.stickMax
      )
    ) {
      return null;
    }
    if (
      !(
        p.cx >= controls.cStickMin &&
        p.cx <= controls.cStickMax &&
        p.cy >= controls.cStickMin &&
        p.cy <= controls.cStickMax
      )
    ) {
      return null;
    }
    return p;
  }
  if (typeof rawPad !== 'object' || rawPad === null) return null;
  if (CAN_FAST_INSPECT && isProxyFn!(rawPad)) return null;
  if (!isPlainObject(rawPad)) return null;
  if (CAN_FAST_INSPECT) {
    if (Object.hasOwn(Object.prototype, 'writable')) return null;
    if (gOPN(rawPad).length !== 5 && Object.keys(rawPad).length !== 5) return null;
    const dB = gOPD(rawPad, 'buttons');
    const dLx = gOPD(rawPad, 'lx');
    const dLy = gOPD(rawPad, 'ly');
    const dCx = gOPD(rawPad, 'cx');
    const dCy = gOPD(rawPad, 'cy');
    if (
      !dB ||
      !dLx ||
      !dLy ||
      !dCx ||
      !dCy ||
      !dB.enumerable ||
      !dLx.enumerable ||
      !dLy.enumerable ||
      !dCx.enumerable ||
      !dCy.enumerable ||
      dB.writable === undefined ||
      dLx.writable === undefined ||
      dLy.writable === undefined ||
      dCx.writable === undefined ||
      dCy.writable === undefined
    ) {
      return null;
    }
    return checkPadValues(dB.value, dLx.value, dLy.value, dCx.value, dCy.value, controls);
  }
  if (Object.keys(rawPad).length !== 5) return null;
  const dB = gOPD(rawPad, 'buttons');
  const dLx = gOPD(rawPad, 'lx');
  const dLy = gOPD(rawPad, 'ly');
  const dCx = gOPD(rawPad, 'cx');
  const dCy = gOPD(rawPad, 'cy');
  if (
    !dB ||
    !dLx ||
    !dLy ||
    !dCx ||
    !dCy ||
    !dB.enumerable ||
    !dLx.enumerable ||
    !dLy.enumerable ||
    !dCx.enumerable ||
    !dCy.enumerable ||
    !Object.hasOwn(dB, 'value') ||
    !Object.hasOwn(dLx, 'value') ||
    !Object.hasOwn(dLy, 'value') ||
    !Object.hasOwn(dCx, 'value') ||
    !Object.hasOwn(dCy, 'value')
  ) {
    return null;
  }
  return checkPadValues(dB.value, dLx.value, dLy.value, dCx.value, dCy.value, controls);
}
