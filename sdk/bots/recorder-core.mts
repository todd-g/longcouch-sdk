// Internal recorder core shared by replay.mts and provider.mts.
// Not part of the public @longcouch/sdk/bots API surface.
import {
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  isFrameIndex,
  isSlot,
  padEquals,
  type PadInput,
  type Slot,
} from './protocol.mts';
import type { BotInputRecorder, BotInputTape, InputSource, RecordedInput, SeatInputTrack } from './replay.mts';
import { freezePadValues } from './inspect-internal.mts';

export const VALID_SOURCES: ReadonlySet<string> = new Set<InputSource>([
  'bot',
  'neutral-timeout',
  'neutral-invalid',
  'neutral-disabled',
  'neutral-unassigned',
  'neutral-crashed',
  'neutral-missing',
]);

export interface IndexedTrack {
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

export function lookupChange(track: IndexedTrack, frame: number): RecordedInput | null {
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
  } else if (idx > 0 && changes[idx - 1]!.frame <= frame) {
    track.hint = idx - 1;
    return changes[idx - 1]!;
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

export function lookupTrack(track: IndexedTrack, frame: number): RecordedInput | null {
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
  return freezePadValues(pad.buttons, pad.lx, pad.ly, pad.cx, pad.cy);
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

export interface InternalBotInputRecorder extends BotInputRecorder {
  /**
   * Fast path for provider.mts when using its internal recorder and an already-validated
   * frozen PadInput: avoids re-cloning pad and intermediate RecordedInput allocations.
   */
  recordTrusted(
    seat: Slot,
    frame: number,
    generation: number,
    pad: Readonly<PadInput>,
    source: InputSource,
  ): Readonly<PadInput>;
  hasTrusted(seat: Slot, frame: number): boolean;
  padForTrusted(seat: Slot, frame: number): RecordedInput | null;
}

export function createInternalInputRecorder(): InternalBotInputRecorder {
  const tracks: (MutableSeatTrack | null)[] = [null, null, null, null];

  function appendTrusted(
    seat: Slot,
    frame: number,
    generation: number,
    pad: Readonly<PadInput>,
    source: InputSource,
  ): Readonly<PadInput> {
    const existingTrack = tracks[seat]!;
    if (existingTrack === null) {
      const clean = Object.freeze({ seat, frame, generation, pad, source });
      tracks[seat] = {
        seat,
        firstFrame: frame,
        lastFrame: frame,
        changes: [clean],
        hint: 0,
      };
      return pad;
    }

    if (frame <= existingTrack.lastFrame) {
      const committed = lookupChange(existingTrack, frame);
      if (!committed) {
        throw new RangeError(`Cannot record frame ${frame} before track start ${existingTrack.firstFrame}`);
      }
      if (!padEquals(committed.pad, pad) || committed.source !== source || committed.generation !== generation) {
        throw new Error(`Committed input mismatch at seat ${seat} frame ${frame}`);
      }
      return committed.pad;
    }

    if (frame > existingTrack.lastFrame + 1) {
      const prior = existingTrack.changes[existingTrack.changes.length - 1]!;
      if (prior.source !== 'neutral-missing') {
        existingTrack.changes.push(
          Object.freeze({
            seat,
            frame: existingTrack.lastFrame + 1,
            generation: prior.generation,
            pad: NEUTRAL_PAD,
            source: 'neutral-missing',
          }),
        );
      }
    }
    const lastChange = existingTrack.changes[existingTrack.changes.length - 1]!;
    existingTrack.lastFrame = frame;
    if (!padEquals(lastChange.pad, pad) || lastChange.source !== source || lastChange.generation !== generation) {
      const clean = Object.freeze({ seat, frame, generation, pad, source });
      existingTrack.changes.push(clean);
      existingTrack.hint = existingTrack.changes.length - 1;
      return pad;
    }
    return lastChange.pad;
  }

  return {
    recordTrusted(seat, frame, generation, pad, source) {
      return appendTrusted(seat, frame, generation, pad, source);
    },

    hasTrusted(seat, frame) {
      const track = tracks[seat]!;
      return track !== null && frame >= track.firstFrame && frame <= track.lastFrame;
    },

    padForTrusted(seat, frame) {
      const track = tracks[seat]!;
      return track !== null && frame >= track.firstFrame && frame <= track.lastFrame
        ? lookupTrack(track, frame)
        : null;
    },

    record(entry: RecordedInput): RecordedInput {
      const seat = entry.seat;
      if (!isSlot(seat)) throw new RangeError(`Invalid seat: ${String(seat)}`);
      const frame = entry.frame;
      if (!isFrameIndex(frame)) throw new RangeError(`Invalid frame: ${String(frame)}`);
      const generation = entry.generation;
      if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new RangeError(`Invalid generation: ${String(generation)}`);
      }
      const source = entry.source;
      const pad = entry.pad;
      if (source !== 'bot') {
        if (!VALID_SOURCES.has(source)) throw new RangeError(`Invalid input source: ${String(source)}`);
        if (!padEquals(pad, NEUTRAL_PAD)) {
          throw new RangeError('Fallback input must be neutral');
        }
      }
      const existingTrack = tracks[seat]!;
      if (existingTrack === null) {
        const clean = freezeEntry(entry);
        tracks[seat] = {
          seat,
          firstFrame: frame,
          lastFrame: frame,
          changes: [clean],
          hint: 0,
        };
        return clean;
      }

      if (frame <= existingTrack.lastFrame) {
        const committed = lookupChange(existingTrack, frame);
        if (!committed) {
          throw new RangeError(`Cannot record frame ${frame} before track start ${existingTrack.firstFrame}`);
        }
        if (!padEquals(committed.pad, pad) || committed.source !== source || committed.generation !== generation) {
          throw new Error(`Committed input mismatch at seat ${seat} frame ${frame}`);
        }
        return committed.frame === frame
          ? committed
          : Object.freeze({
              seat: committed.seat,
              frame,
              generation: committed.generation,
              pad: committed.pad,
              source: committed.source,
            });
      }

      if (frame > existingTrack.lastFrame + 1) {
        const prior = existingTrack.changes[existingTrack.changes.length - 1]!;
        if (prior.source !== 'neutral-missing') {
          existingTrack.changes.push(
            Object.freeze({
              seat,
              frame: existingTrack.lastFrame + 1,
              generation: prior.generation,
              pad: NEUTRAL_PAD,
              source: 'neutral-missing',
            }),
          );
        }
      }
      const lastChange = existingTrack.changes[existingTrack.changes.length - 1]!;
      existingTrack.lastFrame = frame;
      if (
        !padEquals(lastChange.pad, pad) ||
        lastChange.source !== source ||
        lastChange.generation !== generation
      ) {
        const clean = freezeEntry(entry);
        existingTrack.changes.push(clean);
        existingTrack.hint = existingTrack.changes.length - 1;
        return clean;
      }
      return freezeEntry(entry, lastChange.pad);
    },

    has(seat: Slot, frame: number): boolean {
      const track = isSlot(seat) ? tracks[seat]! : null;
      return track !== null && isFrameIndex(frame) && frame >= track.firstFrame && frame <= track.lastFrame;
    },

    padFor(seat: Slot, frame: number): RecordedInput | null {
      const track = isSlot(seat) ? tracks[seat]! : null;
      return track !== null ? lookupTrack(track, frame) : null;
    },

    exportTape(): BotInputTape {
      const sorted: SeatInputTrack[] = [];
      for (let s = 0; s < 4; s++) {
        const track = tracks[s]!;
        if (track !== null) {
          sorted.push(
            Object.freeze({
              seat: track.seat,
              firstFrame: track.firstFrame,
              lastFrame: track.lastFrame,
              changes: Object.freeze(track.changes.slice()),
            }),
          );
        }
      }
      return Object.freeze({
        version: PROTOCOL_VERSION,
        tracks: Object.freeze(sorted),
      });
    },
  };
}
