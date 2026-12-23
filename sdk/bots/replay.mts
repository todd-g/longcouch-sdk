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
  padEquals,
  validatePadInput,
  type ControlLimits,
  type PadInput,
  type Slot,
} from './protocol.mts';
import { VALID_SOURCES, createInternalInputRecorder, type IndexedTrack } from './recorder-core.mts';

function lookupChange(track: IndexedTrack, frame: number): RecordedInput | null {
  const changes = track.changes;
  const len = changes.length;
  if (!isFrameIndex(frame) || frame < track.firstFrame || frame > track.lastFrame || len === 0) {
    return null;
  }
  let idx = track.hint;
  if (idx >= len) idx = len - 1;
  const cur = changes[idx]!;
  if (cur.frame <= frame) {
    if (idx + 1 >= len || changes[idx + 1]!.frame > frame) return cur;
    if (idx + 2 >= len || changes[idx + 2]!.frame > frame) {
      track.hint = idx + 1;
      return changes[idx + 1]!;
    }
  }
  let lo = 0;
  let hi = len - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = changes[mid]!;
    if (entry.frame <= frame) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  track.hint = best;
  return changes[best]!;
}

function lookupTrack(track: IndexedTrack, frame: number): RecordedInput | null {
  const base = lookupChange(track, frame);
  if (base === null) return null;
  if (base.frame === frame) return base;
  return Object.freeze({
    seat: base.seat,
    frame,
    generation: base.generation,
    pad: base.pad,
    source: base.source,
  });
}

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

export function parseTape(json: string, controls: ControlLimits = TAPE_LIMITS): BotInputTape {
  if (typeof json !== 'string' || json.length === 0 || json.length > MAX_TAPE_JSON_BYTES) {
    throw new RangeError('Invalid tape JSON size');
  }
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('Tape must be an object');
  }
  if (!('version' in raw) || raw.version !== PROTOCOL_VERSION || !('tracks' in raw) || !Array.isArray(raw.tracks)) {
    throw new TypeError('Unsupported tape version or missing tracks');
  }
  const seenSeats = new Set<Slot>();
  const tracks: SeatInputTrack[] = [];
  const rawTracks: readonly unknown[] = raw.tracks;
  for (const t of rawTracks) {
    if (typeof t !== 'object' || t === null || Array.isArray(t)) {
      throw new TypeError('Track must be an object');
    }
    if (!('seat' in t) || !isSlot(t.seat) || seenSeats.has(t.seat))
      throw new RangeError('Invalid or duplicate track seat');
    seenSeats.add(t.seat);
    if (
      !('firstFrame' in t) ||
      !('lastFrame' in t) ||
      !isFrameIndex(t.firstFrame) ||
      !isFrameIndex(t.lastFrame) ||
      t.lastFrame < t.firstFrame
    ) {
      throw new RangeError('Invalid track frame bounds');
    }
    if (!('changes' in t) || !Array.isArray(t.changes) || t.changes.length === 0) {
      throw new RangeError('Track changes must be a non-empty array');
    }
    const changes: RecordedInput[] = [];
    let prevFrame = -1;
    const rawChanges: readonly unknown[] = t.changes;
    for (const c of rawChanges) {
      if (typeof c !== 'object' || c === null || Array.isArray(c)) {
        throw new TypeError('Change entry must be an object');
      }
      if (!('seat' in c) || c.seat !== t.seat) throw new RangeError('Change seat mismatch');
      if (
        !('frame' in c) ||
        !isFrameIndex(c.frame) ||
        c.frame <= prevFrame ||
        c.frame < t.firstFrame ||
        c.frame > t.lastFrame
      ) {
        throw new RangeError('Change frames must be strictly increasing within track bounds');
      }
      if (
        !('generation' in c) ||
        typeof c.generation !== 'number' ||
        !Number.isSafeInteger(c.generation) ||
        c.generation < 0
      ) {
        throw new RangeError('Invalid change generation');
      }
      if (!('source' in c) || typeof c.source !== 'string' || !isInputSource(c.source)) {
        throw new RangeError('Invalid change source');
      }
      if (!('pad' in c)) throw new RangeError('Missing recorded pad');
      const padResult = validatePadInput(c.pad, controls);
      if (!padResult.ok) throw new RangeError(`Invalid recorded pad: ${padResult.reason}`);
      if (c.source !== 'bot' && !padEquals(padResult.value, NEUTRAL_PAD)) {
        throw new RangeError('Fallback input must be neutral');
      }
      prevFrame = c.frame;
      changes.push(
        Object.freeze({
          seat: t.seat,
          frame: c.frame,
          generation: c.generation,
          pad: padResult.value,
          source: c.source,
        }),
      );
    }
    if (changes[0]!.frame !== t.firstFrame) {
      throw new RangeError('First change must match track firstFrame');
    }
    tracks.push(
      Object.freeze({
        seat: t.seat,
        firstFrame: t.firstFrame,
        lastFrame: t.lastFrame,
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
    const indexed: IndexedTrack = {
      firstFrame: track.firstFrame,
      lastFrame: track.lastFrame,
      changes: track.changes,
      hint: 0,
    };
    bySeat[track.seat] = indexed;
    indexedTracks.push({ seat: track.seat, track: indexed });
    seats.push(track.seat);
  }
  const frozenSeats = Object.freeze(seats);

  return {
    tape,
    seats: frozenSeats,
    padFor(seat: Slot, frame: number): RecordedInput | null {
      const track = isSlot(seat) ? bySeat[seat]! : null;
      return track !== null ? lookupTrack(track, frame) : null;
    },
    padAt(seat: Slot, frame: number): Readonly<PadInput> {
      const track = isSlot(seat) ? bySeat[seat]! : null;
      return track !== null ? (lookupChange(track, frame)?.pad ?? NEUTRAL_PAD) : NEUTRAL_PAD;
    },
    padsForFrame(frame: number): Partial<Record<Slot, Readonly<PadInput>>> {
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
