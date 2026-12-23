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
import type { GameReader, Moment, Observation, ResultEvent } from './types.ts';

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

/** Internal O(1) rollback snapshot used by confirmedReader (not serialized across threads). */
export interface LightObserverSnapshot {
  readonly armed: boolean;
  readonly pendingKey: string | null;
  readonly pendingFrame: number;
  readonly memo: ReadonlyMap<string, number> | null;
  readonly startFrame: number;
  readonly seen: ReadonlyMap<string, number>;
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

const EMPTY_SEEN: ReadonlyMap<string, number> = new Map();

function mapsEqual(a: Map<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  // Readers can use insertion order to break ties. Preserve it across replay.
  const entries = b.entries();
  for (const [key, value] of a) {
    const next = entries.next();
    if (next.done || next.value[0] !== key || !Object.is(next.value[1], value)) return false;
  }
  return true;
}

export const createInternalResultsObserver = (
  reader: GameReader,
  emit: (event: ResultEvent) => void,
  settleFrames: number = SETTLE_FRAMES,
): InternalResumableObserver => {
  let armed = false;
  let pendingKey: string | null = null;
  let pendingFrame = 0;
  const memo = new Map<string, number>();
  // The match being watched: when it started, what the reader saw last, and what happened.
  let startFrame = 0;
  const seen = new Map<string, number>();
  let timeline: Moment[] = [];
  let timelineEpoch = 0;
  let nextTimelineEpoch = 1;
  let cut = false;
  // Moments told live but never part of the result (reader.passing): they
  // stay in `timeline` so a confirmed reader publishes them in order, and
  // have their own allowance so they never cut the result's timeline short.
  const passing = reader.passing;
  const isPassing = (kind: string): boolean => passing?.has(kind) === true;
  let kept = 0;
  const countKept = (list: readonly Moment[]): number => list.reduce((n, m) => n + (isPassing(m.kind) ? 0 : 1), 0);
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
  const watch = (mem: Mem, frame: number, again = true): void => {
    if (!reader.watch) return;
    const f = frame - startFrame;
    try {
      const said = reader.watch(mem, seen, (m) => {
        if (isPassing(m.kind)) {
          if (timeline.length < 2 * TIMELINE_MAX) timeline.push({ f, ...m });
        } else if (kept < TIMELINE_MAX) {
          timeline.push({ f, ...m });
          kept++;
        } else cut = true;
      });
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
    if (observation?.phase !== 'final') {
      pendingKey = null;
      if (observation?.phase === 'play') {
        lastPlay = frame;
        if (!armed) start(frame);
        armed = true;
        if (memo.size > 0) memo.clear();
        watch(mem, frame);
      }
      return;
    }
    if (!armed) return;
    // Keep watching while the result settles: a race goes straight to final
    // when the last person crosses the line, so their last lap and finish
    // are only seen here. Readers never report past the end of a match.
    watch(mem, frame);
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
    const result = !reader.watch
      ? observation.result
      : cut
        ? { ...observation.result, timeline: shown, timelineCut: true }
        : { ...observation.result, timeline: shown };
    emit({ frame, result });
  };
  /** What `now` will say, from this look: after `watch`, which never reads what it keeps. */
  const keep = (mem: Mem): void => {
    if (!reader.keep) return;
    try {
      reader.keep(mem, seen);
    } catch {
      // A look it can't read, or anything else: `now` says nothing until a look it can.
      forgetNow(seen);
    }
  };
  const signature = reader.signature;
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
      memo.clear();
      for (const [k, v] of state.memo) memo.set(k, v);
      startFrame = state.startFrame;
      seen.clear();
      for (const [k, v] of state.seen) seen.set(k, v);
      timeline = state.timeline.map((m) => ({ ...m }));
      timelineEpoch = nextTimelineEpoch++;
      kept = countKept(timeline);
      cut = state.cut;
      lastPlay = Number.NEGATIVE_INFINITY;
    },
    snapshotLight: (prev?: LightObserverSnapshot): LightObserverSnapshot => {
      const seenSnap =
        seen.size === 0 ? EMPTY_SEEN : prev && mapsEqual(seen, prev.seen) ? prev.seen : new Map(seen);
      const memoSnap =
        memo.size === 0 ? null : prev?.memo && mapsEqual(memo, prev.memo) ? prev.memo : new Map(memo);
      return {
        armed,
        pendingKey,
        pendingFrame,
        memo: memoSnap,
        startFrame,
        seen: seenSnap,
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
        if (memo.size > 0) memo.clear();
      } else if (!mapsEqual(memo, state.memo)) {
        memo.clear();
        for (const [k, v] of state.memo) memo.set(k, v);
      }
      startFrame = state.startFrame;
      if (!mapsEqual(seen, state.seen)) {
        seen.clear();
        for (const [k, v] of state.seen) seen.set(k, v);
      }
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
      let observation: Observation | null;
      try {
        let matches = true;
        for (let i = 0; i < signature.length; i++) {
          const entry = signature[i]!;
          if (mem.u32(entry[0]) !== entry[1]) {
            matches = false;
            break;
          }
        }
        observation = matches ? reader.observe(mem, memo) : null;
      } catch (err) {
        forgetNow(seen);
        if (err instanceof Unreadable) return;
        throw err;
      }
      settle(frame, mem, observation);
      if (armed && observation) keep(mem);
      else forgetNow(seen);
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
