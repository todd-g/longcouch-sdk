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

export type InputSource =
  | 'bot'
  | 'neutral-timeout'
  | 'neutral-invalid'
  | 'neutral-disabled'
  | 'neutral-unassigned'
  | 'neutral-crashed'
  | 'neutral-missing';

const VALID_SOURCES: ReadonlySet<string> = new Set<InputSource>([
  'bot',
  'neutral-timeout',
  'neutral-invalid',
  'neutral-disabled',
  'neutral-unassigned',
  'neutral-crashed',
  'neutral-missing',
]);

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

interface IndexedTrack {
  readonly firstFrame: number;
  readonly lastFrame: number;
  readonly changes: readonly RecordedInput[];
  hint: number;
}

interface MutableSeatTrack {
  readonly seat: Slot;
  firstFrame: number;
  lastFrame: number;
  readonly changes: RecordedInput[];
  hint: number;
}

const TAPE_LIMITS: ControlLimits = Object.freeze({
  buttonMask: 0xffffffff,
  stickMin: -32768,
  stickMax: 32767,
  cStickMin: -32768,
  cStickMax: 32767,
});

function lookupChange(track: IndexedTrack, frame: number): RecordedInput | null {
  const changes = track.changes;
  const len = changes.length;
  if (!isFrameIndex(frame) || frame < track.firstFrame || frame > track.lastFrame || len === 0) {
    return null;
  }
  // O(1) fast path for sequential forward replay and adjacent rollback ticks.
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

function freezePad(pad: Readonly<PadInput>): Readonly<PadInput> {
  if (pad === NEUTRAL_PAD) return NEUTRAL_PAD;
  return Object.freeze({
    buttons: pad.buttons,
    lx: pad.lx,
    ly: pad.ly,
    cx: pad.cx,
    cy: pad.cy,
  });
}

function freezeEntry(entry: RecordedInput, reusedPad?: Readonly<PadInput>): RecordedInput {
  return Object.freeze({
    seat: entry.seat,
    frame: entry.frame,
    generation: entry.generation,
    pad: reusedPad ?? freezePad(entry.pad),
    source: entry.source,
  });
}

export function createInputRecorder(): BotInputRecorder {
  const tracks = new Map<Slot, MutableSeatTrack>();

  return {
    record(entry: RecordedInput): RecordedInput {
      if (!isSlot(entry.seat)) throw new RangeError(`Invalid seat: ${String(entry.seat)}`);
      if (!isFrameIndex(entry.frame)) throw new RangeError(`Invalid frame: ${String(entry.frame)}`);
      if (!Number.isSafeInteger(entry.generation) || entry.generation < 0) {
        throw new RangeError(`Invalid generation: ${String(entry.generation)}`);
      }
      if (!VALID_SOURCES.has(entry.source)) throw new RangeError(`Invalid input source: ${String(entry.source)}`);

      if (entry.source !== 'bot' && !padEquals(entry.pad, NEUTRAL_PAD)) {
        throw new RangeError('Fallback input must be neutral');
      }
      const existingTrack = tracks.get(entry.seat);
      if (!existingTrack) {
        const clean = freezeEntry(entry);
        tracks.set(clean.seat, {
          seat: clean.seat,
          firstFrame: clean.frame,
          lastFrame: clean.frame,
          changes: [clean],
          hint: 0,
        });
        return clean;
      }

      if (entry.frame <= existingTrack.lastFrame) {
        const committed = lookupTrack(existingTrack, entry.frame);
        if (!committed) {
          throw new RangeError(`Cannot record frame ${entry.frame} before track start ${existingTrack.firstFrame}`);
        }
        if (
          !padEquals(committed.pad, entry.pad) ||
          committed.source !== entry.source ||
          committed.generation !== entry.generation
        ) {
          throw new Error(`Committed input mismatch at seat ${entry.seat} frame ${entry.frame}`);
        }
        return committed;
      }

      if (entry.frame > existingTrack.lastFrame + 1) {
        // A delta means "held" only across ticks that were actually sampled.
        // Encode a gap as one neutral run, regardless of how many ticks elapsed.
        const prior = existingTrack.changes[existingTrack.changes.length - 1]!;
        if (prior.source !== 'neutral-missing') {
          existingTrack.changes.push(
            freezeEntry(
              {
                seat: entry.seat,
                frame: existingTrack.lastFrame + 1,
                generation: prior.generation,
                source: 'neutral-missing',
                pad: NEUTRAL_PAD,
              },
              NEUTRAL_PAD,
            ),
          );
        }
      }
      const lastChange = existingTrack.changes[existingTrack.changes.length - 1]!;
      existingTrack.lastFrame = entry.frame;
      if (
        !padEquals(lastChange.pad, entry.pad) ||
        lastChange.source !== entry.source ||
        lastChange.generation !== entry.generation
      ) {
        const clean = freezeEntry(entry);
        existingTrack.changes.push(clean);
        existingTrack.hint = existingTrack.changes.length - 1;
        return clean;
      }
      return freezeEntry(entry, lastChange.pad);
    },

    has(seat: Slot, frame: number): boolean {
      const track = tracks.get(seat);
      return track !== undefined && isFrameIndex(frame) && frame >= track.firstFrame && frame <= track.lastFrame;
    },

    padFor(seat: Slot, frame: number): RecordedInput | null {
      const track = tracks.get(seat);
      return track ? lookupTrack(track, frame) : null;
    },

    exportTape(): BotInputTape {
      const sorted = [...tracks.values()]
        .sort((a, b) => a.seat - b.seat)
        .map((track) =>
          Object.freeze({
            seat: track.seat,
            firstFrame: track.firstFrame,
            lastFrame: track.lastFrame,
            changes: Object.freeze(track.changes.slice()),
          }),
        );
      return Object.freeze({
        version: PROTOCOL_VERSION,
        tracks: Object.freeze(sorted),
      });
    },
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
  const bySeat = new Map<Slot, IndexedTrack>();
  const indexedTracks: { readonly seat: Slot; readonly track: IndexedTrack }[] = [];
  const seats: Slot[] = [];
  for (const track of tape.tracks) {
    const indexed: IndexedTrack = {
      firstFrame: track.firstFrame,
      lastFrame: track.lastFrame,
      changes: track.changes,
      hint: 0,
    };
    bySeat.set(track.seat, indexed);
    indexedTracks.push({ seat: track.seat, track: indexed });
    seats.push(track.seat);
  }
  const frozenSeats = Object.freeze(seats);

  return {
    tape,
    seats: frozenSeats,
    padFor(seat: Slot, frame: number): RecordedInput | null {
      const track = bySeat.get(seat);
      return track ? lookupTrack(track, frame) : null;
    },
    padAt(seat: Slot, frame: number): Readonly<PadInput> {
      const track = bySeat.get(seat);
      return track ? (lookupChange(track, frame)?.pad ?? NEUTRAL_PAD) : NEUTRAL_PAD;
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
