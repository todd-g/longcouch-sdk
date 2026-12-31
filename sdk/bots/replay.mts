// @ref LLP 0010#d2
// Input history recorder and zero-bot deterministic replay controller.
// Records the actual chosen pad values (including button releases and neutral
// fallbacks) so rollback and replay reuse identical inputs without rerunning bots.
import {
  DEFAULT_CONTROL_LIMITS,
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  isFrameIndex,
  isSlot,
  type ControlLimits,
  type PadInput,
  type Slot,
} from './protocol.mts';
import {
  VALID_SOURCES,
  createInternalInputRecorder,
  lookupChange,
  lookupTrack,
  type IndexedTrack,
} from './recorder-core.mts';
import { freezeIntPadValues, freezePadValues } from './inspect-internal.mts';

export type InputSource =
  | 'bot'
  | 'neutral-timeout'
  | 'neutral-invalid'
  | 'neutral-disabled'
  | 'neutral-unassigned'
  | 'neutral-crashed'
  | 'neutral-missing';

function isInputSource(value: string): value is InputSource {
  return VALID_SOURCES.has(value);
}

export interface RecordedInput {
  readonly seat: Slot;
  readonly frame: number;
  readonly generation: number;
  readonly pad: Readonly<PadInput>;
  readonly source: InputSource;
}

export interface SeatInputTrack {
  readonly seat: Slot;
  readonly firstFrame: number;
  readonly lastFrame: number;
  /** Delta-encoded entries sorted by ascending frame (first frame always stored). */
  readonly changes: readonly RecordedInput[];
}

export interface BotInputTape {
  readonly version: typeof PROTOCOL_VERSION;
  readonly tracks: readonly SeatInputTrack[];
}

export interface BotInputRecorder {
  record(entry: RecordedInput): RecordedInput;
  has(seat: Slot, frame: number): boolean;
  padFor(seat: Slot, frame: number): RecordedInput | null;
  exportTape(): BotInputTape;
}

export interface ReplayController {
  readonly tape: BotInputTape;
  readonly seats: readonly Slot[];
  padFor(seat: Slot, frame: number): RecordedInput | null;
  padAt(seat: Slot, frame: number): Readonly<PadInput>;
  padsForFrame(frame: number): Partial<Record<Slot, Readonly<PadInput>>>;
}

const TAPE_LIMITS: ControlLimits = Object.freeze({
  buttonMask: 0xffffffff,
  stickMin: -32768,
  stickMax: 32767,
  cStickMin: -32768,
  cStickMax: 32767,
});

export function createInputRecorder(): BotInputRecorder {
  const internal = createInternalInputRecorder();
  return {
    record: internal.record,
    has: internal.has,
    padFor: internal.padFor,
    exportTape: internal.exportTape,
  };
}

export function serializeTape(tape: BotInputTape): string {
  return JSON.stringify(tape);
}

const MAX_TAPE_JSON_BYTES = 16 * 1024 * 1024;
const MAX_SAFE_INT = 9007199254740991;
const BAD_AXIS = 0x7fffffff;
const SEAT_ENTRY_HEADS = [
  '{"seat":0,"frame":',
  '{"seat":1,"frame":',
  '{"seat":2,"frame":',
  '{"seat":3,"frame":',
] as const;

interface ScanCursor {
  p: number;
}

function scanUint(s: string, len: number, cur: ScanCursor): number {
  let p = cur.p;
  const c = s.charCodeAt(p);
  if (c === 48) {
    cur.p = p + 1;
    return 0;
  }
  if (c < 49 || c > 57) return -1;
  let v = c - 48;
  p++;
  while (p < len) {
    const d = s.charCodeAt(p) - 48;
    if (d < 0 || d > 9) break;
    v = v * 10 + d;
    if (v > MAX_SAFE_INT) return -1;
    p++;
  }
  cur.p = p;
  return v;
}

function scanAxis(s: string, len: number, cur: ScanCursor): number {
  let p = cur.p;
  let c = s.charCodeAt(p);
  if (c === 45 /* '-' */) {
    p++;
    c = s.charCodeAt(p);
    if (c < 49 || c > 57) return BAD_AXIS; // rejects -0 and non-digits
    let v = c - 48;
    p++;
    while (p < len) {
      const d = s.charCodeAt(p) - 48;
      if (d < 0 || d > 9) break;
      v = v * 10 + d;
      if (v > 32768) return BAD_AXIS;
      p++;
    }
    cur.p = p;
    return -v;
  }
  if (c === 48) {
    cur.p = p + 1;
    return 0;
  }
  if (c < 49 || c > 57) return BAD_AXIS;
  let v = c - 48;
  p++;
  while (p < len) {
    const d = s.charCodeAt(p) - 48;
    if (d < 0 || d > 9) break;
    v = v * 10 + d;
    if (v > 32767) return BAD_AXIS;
    p++;
  }
  cur.p = p;
  return v;
}

function scanNeutralSource(s: string, cur: ScanCursor): InputSource | null {
  const p = cur.p;
  if (!s.startsWith('neutral-', p)) return null;
  const p8 = p + 8;
  if (s.startsWith('timeout"}', p8)) {
    cur.p = p8 + 9;
    return 'neutral-timeout';
  }
  if (s.startsWith('missing"}', p8)) {
    cur.p = p8 + 9;
    return 'neutral-missing';
  }
  if (s.startsWith('invalid"}', p8)) {
    cur.p = p8 + 9;
    return 'neutral-invalid';
  }
  if (s.startsWith('disabled"}', p8)) {
    cur.p = p8 + 10;
    return 'neutral-disabled';
  }
  if (s.startsWith('crashed"}', p8)) {
    cur.p = p8 + 9;
    return 'neutral-crashed';
  }
  if (s.startsWith('unassigned"}', p8)) {
    cur.p = p8 + 12;
    return 'neutral-unassigned';
  }
  return null;
}

// Fast single-pass strict scanner for canonical serialized tapes produced by serializeTape().
// Enforces exact JSON grammar, canonical key order, no leading zeros / -0 / floats / extra keys,
// strict seat/frame/generation/pad/source/neutral invariants, and control limits.
// Returns null on ANY non-canonical syntax or validation mismatch so parseTape() falls back to
// JSON.parse() + the full validator for exact error classes, messages, and reordered/pretty JSON.
function parseTapeFast(json: string, controls: ControlLimits): BotInputTape | null {
  const len = json.length;
  if (!json.startsWith('{"version":1,"tracks":[')) return null;
  const cur: ScanCursor = { p: 23 };
  const buttonMask = controls.buttonMask;
  const stickMin = controls.stickMin;
  const stickMax = controls.stickMax;
  const cStickMin = controls.cStickMin;
  const cStickMax = controls.cStickMax;

  let seenSeatMask = 0;
  let prevSeat = -1;
  let sorted = true;
  const tracks: SeatInputTrack[] = [];

  if (cur.p < len && json.charCodeAt(cur.p) !== 93 /* ']' */) {
    while (true) {
      if (!json.startsWith('{"seat":', cur.p)) return null;
      cur.p += 8;
      const seatCode = json.charCodeAt(cur.p++) - 48;
      if (seatCode < 0 || seatCode > 3 || (seenSeatMask & (1 << seatCode)) !== 0) return null;
      const seat = seatCode as Slot;
      seenSeatMask |= 1 << seat;
      if (seat < prevSeat) sorted = false;
      prevSeat = seat;

      if (!json.startsWith(',"firstFrame":', cur.p)) return null;
      cur.p += 14;
      const firstFrame = scanUint(json, len, cur);
      if (firstFrame < 0 || !json.startsWith(',"lastFrame":', cur.p)) return null;
      cur.p += 13;
      const lastFrame = scanUint(json, len, cur);
      if (lastFrame < firstFrame || !json.startsWith(',"changes":[', cur.p)) return null;
      cur.p += 12;
      if (cur.p >= len || json.charCodeAt(cur.p) === 93) return null;

      const changes: RecordedInput[] = [];
      let prevFrame = -1;
      const entryHead = SEAT_ENTRY_HEADS[seat];

      while (true) {
        if (!json.startsWith(entryHead, cur.p)) return null;
        cur.p += 18;
        const frame = scanUint(json, len, cur);
        if (frame <= prevFrame || frame < firstFrame || frame > lastFrame) return null;
        if (changes.length === 0 && frame !== firstFrame) return null;
        if (!json.startsWith(',"generation":', cur.p)) return null;
        cur.p += 14;
        const generation = scanUint(json, len, cur);
        if (generation < 0 || !json.startsWith(',"pad":{"buttons":', cur.p)) return null;
        cur.p += 18;
        const buttons = scanUint(json, len, cur);
        if (buttons < 0 || buttons > 0xffffffff || ((buttons & buttonMask) >>> 0) !== (buttons >>> 0)) return null;
        if (!json.startsWith(',"lx":', cur.p)) return null;
        cur.p += 6;
        const lx = scanAxis(json, len, cur);
        if (lx < stickMin || lx > stickMax) return null;

        let ly = 0;
        let cx = 0;
        let cy = 0;
        if (json.startsWith(',"ly":0,"cx":0,"cy":0},"source":"', cur.p)) {
          cur.p += 33;
        } else {
          if (!json.startsWith(',"ly":', cur.p)) return null;
          cur.p += 6;
          ly = scanAxis(json, len, cur);
          if (ly < stickMin || ly > stickMax) return null;
          if (json.startsWith(',"cx":0,"cy":0},"source":"', cur.p)) {
            cur.p += 26;
          } else {
            if (!json.startsWith(',"cx":', cur.p)) return null;
            cur.p += 6;
            cx = scanAxis(json, len, cur);
            if (cx < cStickMin || cx > cStickMax) return null;
            if (json.startsWith(',"cy":0},"source":"', cur.p)) {
              cur.p += 19;
            } else {
              if (!json.startsWith(',"cy":', cur.p)) return null;
              cur.p += 6;
              cy = scanAxis(json, len, cur);
              if (cy < cStickMin || cy > cStickMax) return null;
              if (!json.startsWith('},"source":"', cur.p)) return null;
              cur.p += 12;
            }
          }
        }

        let source: InputSource;
        if (json.startsWith('bot"}', cur.p)) {
          source = 'bot';
          cur.p += 5;
        } else {
          if (buttons !== 0 || lx !== 0 || ly !== 0 || cx !== 0 || cy !== 0) return null;
          const neutralSource = scanNeutralSource(json, cur);
          if (neutralSource === null) return null;
          source = neutralSource;
        }

        const pad = freezeIntPadValues(buttons, lx, ly, cx, cy);
        prevFrame = frame;
        changes.push(Object.freeze({ seat, frame, generation, pad, source }));

        const sep = json.charCodeAt(cur.p++);
        if (sep === 44 /* ',' */) continue;
        if (sep === 93 /* ']' */) break;
        return null;
      }

      if (json.charCodeAt(cur.p++) !== 125 /* '}' */) return null;
      tracks.push(Object.freeze({ seat, firstFrame, lastFrame, changes: Object.freeze(changes) }));

      const tsep = json.charCodeAt(cur.p);
      if (tsep === 44 /* ',' */) {
        cur.p += 1;
        continue;
      }
      if (tsep === 93 /* ']' */) break;
      return null;
    }
  }

  if (cur.p + 2 !== len || json.charCodeAt(cur.p) !== 93 || json.charCodeAt(cur.p + 1) !== 125) return null;
  if (!sorted) tracks.sort((a, b) => a.seat - b.seat);
  return Object.freeze({ version: PROTOCOL_VERSION, tracks: Object.freeze(tracks) });
}

// Fast validator for freshly JSON.parse()'d pad objects (guaranteed plain own data properties).
function validateParsedPad(raw: unknown, controls: ControlLimits): Readonly<PadInput> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new RangeError('Invalid recorded pad: pad must be a plain object');
  }
  const rec = raw as Record<string, unknown>;
  let keyCount = 0;
  for (const k in rec) {
    if (Object.hasOwn(rec, k)) keyCount++;
  }
  if (
    keyCount !== 5 ||
    !Object.hasOwn(rec, 'buttons') ||
    !Object.hasOwn(rec, 'lx') ||
    !Object.hasOwn(rec, 'ly') ||
    !Object.hasOwn(rec, 'cx') ||
    !Object.hasOwn(rec, 'cy')
  ) {
    throw new RangeError('Invalid recorded pad: pad must contain exactly buttons, lx, ly, cx, cy');
  }
  const buttons = rec.buttons;
  const lx = rec.lx;
  const ly = rec.ly;
  const cx = rec.cx;
  const cy = rec.cy;
  if (
    typeof buttons !== 'number' ||
    typeof lx !== 'number' ||
    typeof ly !== 'number' ||
    typeof cx !== 'number' ||
    typeof cy !== 'number'
  ) {
    throw new RangeError('Invalid recorded pad: pad fields must be numbers');
  }
  if (
    (buttons >>> 0) !== buttons ||
    (lx | 0) !== lx ||
    (ly | 0) !== ly ||
    (cx | 0) !== cx ||
    (cy | 0) !== cy
  ) {
    if (
      !Number.isInteger(buttons) ||
      !Number.isInteger(lx) ||
      !Number.isInteger(ly) ||
      !Number.isInteger(cx) ||
      !Number.isInteger(cy)
    ) {
      throw new RangeError('Invalid recorded pad: pad fields must be finite integers');
    }
    if (buttons < 0 || buttons > 0xffffffff) {
      throw new RangeError('Invalid recorded pad: buttons out of unsigned 32-bit range');
    }
  }
  if ((buttons & controls.buttonMask) >>> 0 !== buttons >>> 0) {
    throw new RangeError('Invalid recorded pad: buttons includes disallowed bits outside buttonMask');
  }
  if (lx < controls.stickMin || lx > controls.stickMax || ly < controls.stickMin || ly > controls.stickMax) {
    throw new RangeError('Invalid recorded pad: main stick axis out of legal range');
  }
  if (cx < controls.cStickMin || cx > controls.cStickMax || cy < controls.cStickMin || cy > controls.cStickMax) {
    throw new RangeError('Invalid recorded pad: c-stick axis out of legal range');
  }
  return freezePadValues(buttons, lx, ly, cx, cy);
}

export function parseTape(json: string, controls: ControlLimits = TAPE_LIMITS): BotInputTape {
  if (typeof json !== 'string' || json.length === 0 || json.length > MAX_TAPE_JSON_BYTES) {
    throw new RangeError('Invalid tape JSON size');
  }
  const fast = parseTapeFast(json, controls);
  if (fast !== null) return fast;
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('Tape must be an object');
  }
  if (
    !Object.hasOwn(raw, 'version') ||
    (raw as Record<string, unknown>).version !== PROTOCOL_VERSION ||
    !Object.hasOwn(raw, 'tracks') ||
    !Array.isArray((raw as Record<string, unknown>).tracks)
  ) {
    throw new TypeError('Unsupported tape version or missing tracks');
  }
  let seenSeatMask = 0;
  const tracks: SeatInputTrack[] = [];
  const rawTracks: readonly unknown[] = (raw as Record<string, unknown>).tracks as readonly unknown[];
  for (let ti = 0; ti < rawTracks.length; ti++) {
    const t = rawTracks[ti];
    if (typeof t !== 'object' || t === null || Array.isArray(t)) {
      throw new TypeError('Track must be an object');
    }
    const tRec = t as Record<string, unknown>;
    if (!Object.hasOwn(tRec, 'seat') || !isSlot(tRec.seat) || (seenSeatMask & (1 << tRec.seat)) !== 0) {
      throw new RangeError('Invalid or duplicate track seat');
    }
    const seat = tRec.seat;
    seenSeatMask |= 1 << seat;
    if (
      !Object.hasOwn(tRec, 'firstFrame') ||
      !Object.hasOwn(tRec, 'lastFrame') ||
      !isFrameIndex(tRec.firstFrame) ||
      !isFrameIndex(tRec.lastFrame) ||
      tRec.lastFrame < tRec.firstFrame
    ) {
      throw new RangeError('Invalid track frame bounds');
    }
    const firstFrame = tRec.firstFrame;
    const lastFrame = tRec.lastFrame;
    if (!Object.hasOwn(tRec, 'changes') || !Array.isArray(tRec.changes) || tRec.changes.length === 0) {
      throw new RangeError('Track changes must be a non-empty array');
    }
    const rawChanges: readonly unknown[] = tRec.changes;
    const changes = new Array<RecordedInput>(rawChanges.length);
    let prevFrame = -1;
    for (let ci = 0; ci < rawChanges.length; ci++) {
      const c = rawChanges[ci];
      if (typeof c !== 'object' || c === null || Array.isArray(c)) {
        throw new TypeError('Change entry must be an object');
      }
      const rec = c as Record<string, unknown>;
      if (!Object.hasOwn(rec, 'seat') || rec.seat !== seat) throw new RangeError('Change seat mismatch');
      const frame = Object.hasOwn(rec, 'frame') ? rec.frame : undefined;
      if (
        typeof frame !== 'number' ||
        frame <= prevFrame ||
        frame < firstFrame ||
        frame > lastFrame ||
        ((frame | 0) !== frame && !isFrameIndex(frame))
      ) {
        throw new RangeError('Change frames must be strictly increasing within track bounds');
      }
      const generation = Object.hasOwn(rec, 'generation') ? rec.generation : undefined;
      if (
        typeof generation !== 'number' ||
        generation < 0 ||
        ((generation | 0) !== generation && !Number.isSafeInteger(generation))
      ) {
        throw new RangeError('Invalid change generation');
      }
      const source = Object.hasOwn(rec, 'source') ? rec.source : undefined;
      if (typeof source !== 'string' || (source !== 'bot' && !isInputSource(source))) {
        throw new RangeError('Invalid change source');
      }
      if (!Object.hasOwn(rec, 'pad')) throw new RangeError('Missing recorded pad');
      const pad = validateParsedPad(rec.pad, controls);
      if (source !== 'bot' && pad !== NEUTRAL_PAD) {
        throw new RangeError('Fallback input must be neutral');
      }
      prevFrame = frame;
      changes[ci] = Object.freeze({
        seat,
        frame,
        generation,
        pad,
        source: source as InputSource,
      });
    }
    if (changes[0]!.frame !== firstFrame) {
      throw new RangeError('First change must match track firstFrame');
    }
    tracks.push(
      Object.freeze({
        seat,
        firstFrame,
        lastFrame,
        changes: Object.freeze(changes),
      }),
    );
  }
  tracks.sort((a, b) => a.seat - b.seat);
  return Object.freeze({ version: PROTOCOL_VERSION, tracks: Object.freeze(tracks) });
}

export function createReplayController(tape: BotInputTape): ReplayController {
  const bySeat: (IndexedTrack | null)[] = [null, null, null, null];
  const indexedTracks: { readonly seat: Slot; readonly track: IndexedTrack }[] = [];
  const seats: Slot[] = [];
  for (const track of tape.tracks) {
    const first = track.changes[0] ?? null;
    const second = track.changes.length > 1 ? track.changes[1]! : null;
    const indexed: IndexedTrack = {
      firstFrame: track.firstFrame,
      lastFrame: track.lastFrame,
      changes: track.changes,
      hint: 0,
      curFrame: first ? first.frame : Infinity,
      nextFrame: second ? second.frame : Infinity,
      curEntry: first,
    };
    bySeat[track.seat] = indexed;
    indexedTracks.push({ seat: track.seat, track: indexed });
    seats.push(track.seat);
  }
  const frozenSeats = Object.freeze(seats);
  const t0 = bySeat[0];
  const t1 = bySeat[1];
  const t2 = bySeat[2];
  const t3 = bySeat[3];
  const hasAllFour = t0 !== null && t1 !== null && t2 !== null && t3 !== null;

  return {
    tape,
    seats: frozenSeats,
    padFor(seat: Slot, frame: number): RecordedInput | null {
      const track = isSlot(seat) ? bySeat[seat]! : null;
      return track !== null ? lookupTrack(track, frame) : null;
    },
    padAt(seat: Slot, frame: number): Readonly<PadInput> {
      const track = isSlot(seat) ? bySeat[seat]! : null;
      if (track === null) return NEUTRAL_PAD;
      if (
        typeof frame === 'number' &&
        frame >= track.curFrame &&
        frame < track.nextFrame &&
        frame <= track.lastFrame &&
        ((frame | 0) === frame || Number.isSafeInteger(frame))
      ) {
        return track.curEntry !== null ? track.curEntry.pad : NEUTRAL_PAD;
      }
      return lookupChange(track, frame)?.pad ?? NEUTRAL_PAD;
    },
    padsForFrame(frame: number): Partial<Record<Slot, Readonly<PadInput>>> {
      if (!((frame | 0) === frame ? frame >= 0 : isFrameIndex(frame))) return {};
      if (hasAllFour) {
        const e0 =
          frame >= t0.curFrame && frame < t0.nextFrame && frame <= t0.lastFrame ? t0.curEntry : lookupChange(t0, frame);
        const e1 =
          frame >= t1.curFrame && frame < t1.nextFrame && frame <= t1.lastFrame ? t1.curEntry : lookupChange(t1, frame);
        const e2 =
          frame >= t2.curFrame && frame < t2.nextFrame && frame <= t2.lastFrame ? t2.curEntry : lookupChange(t2, frame);
        const e3 =
          frame >= t3.curFrame && frame < t3.nextFrame && frame <= t3.lastFrame ? t3.curEntry : lookupChange(t3, frame);
        if (e0 !== null && e1 !== null && e2 !== null && e3 !== null) {
          return { 0: e0.pad, 1: e1.pad, 2: e2.pad, 3: e3.pad };
        }
        const pads: Partial<Record<Slot, Readonly<PadInput>>> = {};
        if (e0 !== null) pads[0] = e0.pad;
        if (e1 !== null) pads[1] = e1.pad;
        if (e2 !== null) pads[2] = e2.pad;
        if (e3 !== null) pads[3] = e3.pad;
        return pads;
      }
      const pads: Partial<Record<Slot, Readonly<PadInput>>> = {};
      for (let i = 0; i < indexedTracks.length; i++) {
        const item = indexedTracks[i]!;
        const entry = lookupChange(item.track, frame);
        if (entry) pads[item.seat] = entry.pad;
      }
      return pads;
    },
  };
}

export { DEFAULT_CONTROL_LIMITS };
