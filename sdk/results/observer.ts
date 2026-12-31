/**
 * Turns polls of a game's memory into one result per match.
 *
 * The engine calls `observe` every few frames, and only on frames whose state
 * is settled: no replay pending and every input that built it is a real one,
 * not a prediction (netplay-rollback.js, `_liveStateConfirmed`). On top of
 * that, a result must read the same for `settleFrames` before it is emitted:
 * games keep crediting stats for a moment after the match-over signal (Mario
 * Tennis adds the winning ace about 30 frames after the set). And a match must
 * have been seen in play first, so a results screen left over from before the
 * page joined is never reported.
 *
 * It only reads RDRAM and reports. Nothing here changes the game.
 */
import type { NoteState } from './note.ts';
import { forgetNow } from './kept.ts';
import { createMem, Unreadable, type Mem, type Read32 } from './memory.ts';
import { TIMELINE_MAX } from './reading.ts';
import type { GameReader, Moment, MomentDraft, Observation, ResultEvent } from './types.ts';

/** About 1.5 s. Every results screen we checked holds for far longer. */
export const SETTLE_FRAMES = 90;

/**
 * How long after its last look in play a match still answers `now` (10 s):
 * through a cut scene or the scoreboard between quarters, not into the menus
 * after a match someone quit.
 */
export const LIVE_GAP_FRAMES = 600;

export interface ResultsObserver {
  readonly game: string;
  /** Poll at `frame`. Call only with settled (confirmed) frames. */
  readonly observe: (frame: number, read32: Read32) => void;
  /**
   * Where the match stands for the player at `port`, for a clip saved now
   * (the reader's `now`): what the reader kept at the last settled look,
   * never the game's memory now. Null unless a match is being watched, was
   * seen in play within LIVE_GAP_FRAMES of the last poll, and the reader can
   * say. Never throws.
   */
  readonly now: (port: number | null) => NoteState | null;
}

/** The observer createResultsObserver builds: one that can carry on another thread's. */
export interface ResumableResultsObserver extends ResultsObserver {
  /** Everything a later poll depends on, as plain data: carries a match across threads (rb-worker handover). */
  readonly snapshot: () => ObserverState;
  /** Continue from a snapshot: the polls after it emit exactly what the snapshotted observer's would. */
  readonly restore: (state: ObserverState) => void;
}

/** An observer between two polls (structured-clone and JSON safe). */
export interface ObserverState {
  armed: boolean;
  pendingKey: string | null;
  pendingFrame: number;
  memo: Array<[string, number]>;
  startFrame: number;
  seen: Array<[string, number]>;
  timeline: Moment[];
  cut: boolean;
}

/** Flat [k0, v0, k1, v1, ...] representation of a TrackedMap snapshot. */
export type FlatMapSnapshot = readonly (string | number)[];

/** Materialize a defensive Map copy from a FlatMapSnapshot (for views/now callbacks). */
export function flatToMap(flat: FlatMapSnapshot): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < flat.length; i += 2) {
    m.set(flat[i] as string, flat[i + 1] as number);
  }
  return m;
}

/** Internal O(1) rollback snapshot used by confirmedReader (not serialized across threads). */
export interface LightObserverSnapshot {
  readonly armed: boolean;
  readonly pendingKey: string | null;
  readonly pendingFrame: number;
  readonly memo: FlatMapSnapshot | null;
  readonly memoVersion: number;
  readonly startFrame: number;
  readonly seen: FlatMapSnapshot;
  readonly seenVersion: number;
  readonly timelineEpoch: number;
  readonly timelineRef: readonly Moment[];
  readonly timelineLen: number;
  readonly kept: number;
  readonly cut: boolean;
}

export interface InternalResumableObserver extends ResumableResultsObserver {
  readonly snapshotLight: (prev?: LightObserverSnapshot) => LightObserverSnapshot;
  readonly restoreLight: (state: LightObserverSnapshot) => void;
}

const EMPTY_SEEN_FLAT: FlatMapSnapshot = Object.freeze([]);

let nextMapVersion = 1;

/**
 * Map subclass that assigns a globally unique monotonic version only when entries
 * or insertion order actually change. Tracks dirty mutation count so single-mutation
 * polls skip O(n) equality checks, while multi-mutation polls (e.g., keepRace delete+set)
 * still detect unchanged maps and reuse prior snapshots (LLP 0001 D1).
 */
class TrackedMap extends Map<string, number> {
  version = 0;
  baseVersion = 0;
  dirtyOps = 0;

  override set(key: string, value: number): this {
    const prev = super.get(key);
    if (prev !== undefined) {
      if (prev === value && (prev !== 0 || 1 / prev === 1 / value)) return this;
      if (prev !== prev && value !== value) return this;
    } else if (super.has(key) && Object.is(prev, value)) {
      return this;
    }
    this.version = nextMapVersion++;
    this.dirtyOps++;
    return super.set(key, value);
  }

  getOrInsert(key: string, defaultValue: number): number {
    if (super.has(key)) return super.get(key)!;
    this.set(key, defaultValue);
    return defaultValue;
  }

  getOrInsertComputed(key: string, callback: (key: string) => number): number {
    if (super.has(key)) return super.get(key)!;
    const value = callback(key);
    this.set(key, value);
    return value;
  }

  override delete(key: string): boolean {
    if (super.delete(key)) {
      this.version = this.size === 0 ? 0 : nextMapVersion++;
      this.dirtyOps++;
      return true;
    }
    return false;
  }

  override clear(): void {
    if (this === _trackedMapAnchor) return;
    if (this.size > 0) {
      super.clear();
      this.version = 0;
      this.dirtyOps += 2;
    }
  }

  syncClean(): void {
    this.baseVersion = this.version;
    this.dirtyOps = 0;
  }

  toFlat(): FlatMapSnapshot {
    const out = new Array<string | number>(this.size * 2);
    let i = 0;
    this.forEach((v, k) => {
      out[i++] = k;
      out[i++] = v;
    });
    return out;
  }

  equalsFlat(flat: FlatMapSnapshot): boolean {
    if (this.size * 2 !== flat.length) return false;
    let i = 0;
    for (const [k, v] of this) {
      if (flat[i] !== k || !Object.is(flat[i + 1], v)) return false;
      i += 2;
    }
    return true;
  }

  restoreFromFlat(source: FlatMapSnapshot, version: number): void {
    if (this.version === version) {
      this.baseVersion = version;
      this.dirtyOps = 0;
      return;
    }
    super.clear();
    for (let i = 0; i < source.length; i += 2) {
      super.set(source[i] as string, source[i + 1] as number);
    }
    this.version = version;
    this.baseVersion = version;
    this.dirtyOps = 0;
  }

  restoreEntries(entries: readonly [string, number][]): void {
    super.clear();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      super.set(e[0], e[1]);
    }
    this.version = this.size === 0 ? 0 : nextMapVersion++;
    this.baseVersion = this.version;
    this.dirtyOps = 0;
  }
}

// Keep one inert instance alive so V8 retains TrackedMap's hidden class across major GCs.
const _trackedMapAnchor = new TrackedMap();

export const createInternalResultsObserver = (
  reader: GameReader,
  emit: (event: ResultEvent) => void,
  settleFrames: number = SETTLE_FRAMES,
): InternalResumableObserver => {
  let armed = false;
  let pendingKey: string | null = null;
  let pendingFrame = 0;
  const memo = new TrackedMap();
  // The match being watched: when it started, what the reader saw last, and what happened.
  let startFrame = 0;
  const seen = new TrackedMap();
  let timeline: Moment[] = [];
  let timelineEpoch = 0;
  let nextTimelineEpoch = 1;
  let cut = false;
  // Moments told live but never part of the result (reader.passing): they
  // stay in `timeline` so a confirmed reader publishes them in order, and
  // have their own allowance so they never cut the result's timeline short.
  const passing = reader.passing;
  const watchFn = reader.watch;
  const keepFn = reader.keep;
  const observeFn = reader.observe;
  const isPassing = (kind: string): boolean => passing !== undefined && passing.has(kind);
  let kept = 0;
  const countKept = (list: readonly Moment[]): number => {
    let n = 0;
    for (let i = 0; i < list.length; i++) if (!isPassing(list[i]!.kind)) n++;
    return n;
  };
  // The last poll's frame and the last one seen in play, for `now` only (not
  // carried in a snapshot: a restored observer answers after its next look).
  let lastFrame = 0;
  let lastPlay = Number.NEGATIVE_INFINITY;
  const start = (frame: number) => {
    startFrame = frame;
    seen.clear();
    timeline = [];
    timelineEpoch = nextTimelineEpoch++;
    kept = 0;
    cut = false;
  };
  let currentOffset = 0;
  const emitMoment = (m: MomentDraft): void => {
    if (passing !== undefined && passing.has(m.kind)) {
      if (timeline.length < 2 * TIMELINE_MAX) {
        timeline.push({ f: currentOffset, kind: m.kind, by: m.by, on: m.on, n: m.n });
      }
    } else if (kept < TIMELINE_MAX) {
      timeline.push({ f: currentOffset, kind: m.kind, by: m.by, on: m.on, n: m.n });
      kept++;
    } else cut = true;
  };
  const watch = (mem: Mem, frame: number, again = true): void => {
    if (watchFn === undefined) return;
    currentOffset = frame - startFrame;
    try {
      const said = watchFn(mem, seen, emitMoment);
      if (said === 'restart' && again) {
        // A new match began before the last one finished: start its timeline over.
        start(frame);
        pendingKey = null;
        watch(mem, frame, false);
      }
    } catch (err) {
      if (!(err instanceof Unreadable)) throw err;
    }
  };
  /** One look's phase: arm on play; on a final, keep watching and emit it once it settles. */
  const settle = (frame: number, mem: Mem, observation: Observation | null): void => {
    if (observation === null || observation.phase !== 'final') {
      pendingKey = null;
      if (observation !== null && observation.phase === 'play') {
        lastPlay = frame;
        if (!armed) start(frame);
        armed = true;
        if (memo.size > 0) memo.clear();
        if (watchFn !== undefined) watch(mem, frame);
      }
      return;
    }
    if (!armed) return;
    // Keep watching while the result settles: a race goes straight to final
    // when the last person crosses the line, so their last lap and finish
    // are only seen here. Readers never report past the end of a match.
    if (watchFn !== undefined) watch(mem, frame);
    const key = JSON.stringify(observation.result);
    if (key !== pendingKey) {
      pendingKey = key;
      pendingFrame = frame;
      return;
    }
    if (frame - pendingFrame < settleFrames) return;
    armed = false;
    pendingKey = null;
    // Always decouple emitted result.timeline from the live append-only array.
    const shown = passing ? timeline.filter((m) => !isPassing(m.kind)) : timeline.slice();
    const result =
      watchFn === undefined
        ? observation.result
        : cut
          ? { ...observation.result, timeline: shown, timelineCut: true }
          : { ...observation.result, timeline: shown };
    emit({ frame, result });
  };
  /** What `now` will say, from this look: after `watch`, which never reads what it keeps. */
  const keep = (mem: Mem): void => {
    if (keepFn === undefined) return;
    try {
      keepFn(mem, seen);
    } catch {
      // A look it can't read, or anything else: `now` says nothing until a look it can.
      forgetNow(seen);
    }
  };
  const signature = reader.signature;
  const sigLen = signature.length;
  const sig0Addr = sigLen > 0 ? signature[0]![0] : 0;
  const sig0Val = sigLen > 0 ? signature[0]![1] : 0;
  const sig1Addr = sigLen > 1 ? signature[1]![0] : 0;
  const sig1Val = sigLen > 1 ? signature[1]![1] : 0;
  return {
    game: reader.game,
    snapshot: () => ({
      armed,
      pendingKey,
      pendingFrame,
      memo: [...memo],
      startFrame,
      seen: [...seen],
      timeline: timeline.map((m) => ({ ...m })),
      cut,
    }),
    restore: (state) => {
      armed = state.armed;
      pendingKey = state.pendingKey;
      pendingFrame = state.pendingFrame;
      memo.restoreEntries(state.memo);
      startFrame = state.startFrame;
      seen.restoreEntries(state.seen);
      timeline = state.timeline.map((m) => ({ ...m }));
      timelineEpoch = nextTimelineEpoch++;
      kept = countKept(timeline);
      cut = state.cut;
      lastPlay = Number.NEGATIVE_INFINITY;
    },
    snapshotLight: (prev?: LightObserverSnapshot): LightObserverSnapshot => {
      let seenVersion = seen.version;
      let seenSnap: FlatMapSnapshot;
      if (seenVersion === 0) {
        seenSnap = EMPTY_SEEN_FLAT;
        if (seen.dirtyOps !== 0) seen.syncClean();
      } else if (prev !== undefined && prev.seenVersion === seenVersion) {
        seenSnap = prev.seen;
        if (seen.dirtyOps !== 0) seen.syncClean();
      } else if (
        prev !== undefined &&
        (seen.dirtyOps !== 1 || seen.baseVersion !== prev.seenVersion) &&
        seen.equalsFlat(prev.seen)
      ) {
        // Re-sync version when a reader (e.g., keepRace) deletes and re-inserts identical entries in order.
        seenSnap = prev.seen;
        seenVersion = prev.seenVersion;
        seen.version = seenVersion;
        seen.syncClean();
      } else {
        seenSnap = seen.toFlat();
        seen.syncClean();
      }

      let memoVersion = memo.version;
      let memoSnap: FlatMapSnapshot | null;
      if (memoVersion === 0) {
        memoSnap = null;
        if (memo.dirtyOps !== 0) memo.syncClean();
      } else if (prev !== undefined && prev.memoVersion === memoVersion) {
        memoSnap = prev.memo;
        if (memo.dirtyOps !== 0) memo.syncClean();
      } else if (
        prev !== undefined &&
        prev.memo !== null &&
        (memo.dirtyOps !== 1 || memo.baseVersion !== prev.memoVersion) &&
        memo.equalsFlat(prev.memo)
      ) {
        memoSnap = prev.memo;
        memoVersion = prev.memoVersion;
        memo.version = memoVersion;
        memo.syncClean();
      } else {
        memoSnap = memo.toFlat();
        memo.syncClean();
      }

      if (
        prev !== undefined &&
        prev.armed === armed &&
        prev.pendingKey === pendingKey &&
        prev.pendingFrame === pendingFrame &&
        prev.memoVersion === memoVersion &&
        prev.startFrame === startFrame &&
        prev.seenVersion === seenVersion &&
        prev.timelineEpoch === timelineEpoch &&
        prev.timelineLen === timeline.length &&
        prev.kept === kept &&
        prev.cut === cut
      ) {
        return prev;
      }
      return {
        armed,
        pendingKey,
        pendingFrame,
        memo: memoSnap,
        memoVersion,
        startFrame,
        seen: seenSnap,
        seenVersion,
        timelineEpoch,
        timelineRef: timeline,
        timelineLen: timeline.length,
        kept,
        cut,
      };
    },
    restoreLight: (state: LightObserverSnapshot) => {
      armed = state.armed;
      pendingKey = state.pendingKey;
      pendingFrame = state.pendingFrame;
      if (state.memo === null) {
        memo.clear();
        memo.syncClean();
      } else {
        memo.restoreFromFlat(state.memo, state.memoVersion);
      }
      startFrame = state.startFrame;
      seen.restoreFromFlat(state.seen, state.seenVersion);
      if (timelineEpoch === state.timelineEpoch) {
        timeline.length = state.timelineLen;
      } else {
        // Reattach to the saved round's append-only timeline array and truncate speculative tail.
        timeline = state.timelineRef as Moment[];
        timeline.length = state.timelineLen;
        timelineEpoch = state.timelineEpoch;
      }
      kept = state.kept;
      cut = state.cut;
      lastPlay = Number.NEGATIVE_INFINITY;
    },
    now: (port) => {
      if (!armed || !reader.now || lastFrame - lastPlay > LIVE_GAP_FRAMES) return null;
      try {
        return reader.now(seen, port);
      } catch {
        // Anything wrong: a clip is saved without it.
        return null;
      }
    },
    observe: (frame, read32) => {
      lastFrame = frame;
      const mem = createMem(read32);
      const u32 = mem.u32;
      let observation: Observation | null;
      try {
        let matches: boolean;
        if (sigLen === 0) {
          matches = true;
        } else if (sigLen === 1) {
          matches = u32(sig0Addr) === sig0Val;
        } else if (sigLen === 2) {
          matches = u32(sig0Addr) === sig0Val && u32(sig1Addr) === sig1Val;
        } else {
          matches = true;
          for (let i = 0; i < sigLen; i++) {
            const entry = signature[i]!;
            if (u32(entry[0]) !== entry[1]) {
              matches = false;
              break;
            }
          }
        }
        observation = matches ? observeFn(mem, memo) : null;
      } catch (err) {
        forgetNow(seen);
        if (err instanceof Unreadable) return;
        throw err;
      }
      settle(frame, mem, observation);
      if (armed && observation !== null) {
        if (keepFn !== undefined) keep(mem);
      } else if (seen.size > 0) {
        forgetNow(seen);
      }
    },
  };
};

export const createResultsObserver = (
  reader: GameReader,
  emit: (event: ResultEvent) => void,
  settleFrames: number = SETTLE_FRAMES,
): ResumableResultsObserver => {
  const internal = createInternalResultsObserver(reader, emit, settleFrames);
  return {
    game: internal.game,
    snapshot: internal.snapshot,
    restore: internal.restore,
    now: internal.now,
    observe: internal.observe,
  };
};
