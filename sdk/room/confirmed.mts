export const RESULTS_EVERY_FRAMES = 8;
import type { NoteState } from '../results/note.ts';
import type { Read32 } from '../results/memory.ts';
import {
  createInternalResultsObserver,
  createResultsObserver,
  flatToMap,
  type LightObserverSnapshot,
  type ObserverState,
} from '../results/observer.ts';
import type { GameReader, MomentDraft, ResultEvent } from '../results/types.ts';

export type ConfirmedEvent = {
  seq: number;
  frame: number;
  roundStart: number;
  event: MomentDraft | { kind: 'match.completed'; result: ResultEvent['result'] };
  /** How many views the game splits its picture into in this match, when its reader says (GameReader.views). */
  views?: number;
};

export type ReaderCheckpoint = { game: string; through: number; seq: number; state: ObserverState };

const EMPTY_RESULTS: readonly ResultEvent[] = Object.freeze([]);

function validateResume(reader: GameReader, resume: ReaderCheckpoint): void {
  if (
    resume.game !== reader.game ||
    !Number.isSafeInteger(resume.through) ||
    resume.through < 0 ||
    !Number.isSafeInteger(resume.seq) ||
    resume.seq < 0
  )
    throw Error('Invalid reader checkpoint');
}

// The muted lab has one publisher per match. Frame is the boundary *after*
// a tick. A step can repeat during rollback, but publication is irreversible.
export function confirmedReader(
  reader: GameReader,
  publish: (message: ConfirmedEvent) => void,
  resume?: ReaderCheckpoint,
  makeObserver = createResultsObserver,
) {
  if (makeObserver === createResultsObserver) {
    // Fast O(1) snapshot/rollback path: avoids O(timeline) object cloning on every 8-frame poll.
    let results: ResultEvent[] | readonly ResultEvent[] = EMPTY_RESULTS;
    const observer = createInternalResultsObserver(reader, (event) => {
      if (results === EMPTY_RESULTS) results = [event];
      else (results as ResultEvent[]).push(event);
    });
    if (resume) {
      validateResume(reader, resume);
      observer.restore(resume.state);
    }
    let committed = observer.snapshotLight();
    let lastSnap = committed;
    let through = resume?.through ?? 0;
    let seq = resume?.seq ?? 0;
    let head = through;
    let correctedPolls = 0;
    // Bounded 4-slot ring queue (max 4 speculative polls) — zero Map/iterator/entry allocations.
    const pFrames = [0, 0, 0, 0];
    const pStates: (LightObserverSnapshot | undefined)[] = [undefined, undefined, undefined, undefined];
    const pResults: (readonly ResultEvent[] | undefined)[] = [undefined, undefined, undefined, undefined];
    let pHead = 0;
    let pLen = 0;
    const viewsFn = reader.views;
    const nowFn = reader.now;

    return {
      step(frame: number, read: Read32) {
        if (frame === head + 1 && frame <= 9007199254740991) {
          head = frame;
          if ((frame & 7) !== 0) return;
        } else {
          if (((frame | 0) !== frame && !Number.isSafeInteger(frame)) || frame > head + 1 || frame <= through)
            throw Error('Discontinuous reader step ' + frame);
          if (frame <= head && pLen > 0) {
            // Between two polls the observer has no new state to undo.
            let removed = false;
            while (pLen > 0) {
              const idx = (pHead + pLen - 1) & 3;
              if (pFrames[idx]! < frame) break;
              pLen--;
              pStates[idx] = undefined;
              pResults[idx] = undefined;
              correctedPolls++;
              removed = true;
            }
            if (removed) {
              const lastState = pLen > 0 ? pStates[(pHead + pLen - 1) & 3]! : committed;
              observer.restoreLight(lastState);
              lastSnap = lastState;
            }
          }
          head = frame;
          if ((frame & 7) !== 0) return;
        }
        if (pLen >= 4) throw Error('Observation history exhausted');
        results = EMPTY_RESULTS;
        observer.observe(frame, read);
        const state = observer.snapshotLight(lastSnap);
        lastSnap = state;
        const idx = (pHead + pLen) & 3;
        pFrames[idx] = frame;
        pStates[idx] = state;
        pResults[idx] = results;
        pLen++;
      },
      confirm(frame: number) {
        if (((frame | 0) !== frame && !Number.isSafeInteger(frame)) || frame < through || frame > head)
          throw Error('Invalid confirmation ' + frame);
        through = frame;
        while (pLen > 0 && pFrames[pHead]! <= frame) {
          const idx = pHead;
          pHead = (idx + 1) & 3;
          pLen--;
          const state = pStates[idx]!;
          const pollResults = pResults[idx]!;
          pStates[idx] = undefined;
          pResults[idx] = undefined;
          if (state === committed && pollResults === EMPTY_RESULTS) continue;
          const first = state.startFrame === committed.startFrame ? committed.timelineLen : 0;
          committed = state;
          const hasMoments = first < state.timelineLen;
          const hasResults = pollResults.length > 0;
          if (!hasMoments && !hasResults) continue;
          // From the confirmed look itself, so every page hears the same number with the same moment.
          const count = viewsFn ? (viewsFn(flatToMap(state.seen)) ?? null) : null;
          const hasViews = count !== null && Number.isSafeInteger(count) && count > 0;
          const timeline = state.timelineRef;
          for (let i = first; i < state.timelineLen; i++) {
            const item = timeline[i]!;
            const event: MomentDraft = { kind: item.kind, by: item.by, on: item.on, n: item.n };
            if (hasViews) {
              publish({
                seq: ++seq,
                frame: state.startFrame + item.f,
                roundStart: state.startFrame,
                event,
                views: count!,
              });
            } else {
              publish({
                seq: ++seq,
                frame: state.startFrame + item.f,
                roundStart: state.startFrame,
                event,
              });
            }
          }
          for (let i = 0; i < pollResults.length; i++) {
            const final = pollResults[i]!;
            if (hasViews) {
              publish({
                seq: ++seq,
                frame: final.frame,
                roundStart: state.startFrame,
                event: { kind: 'match.completed', result: final.result },
                views: count!,
              });
            } else {
              publish({
                seq: ++seq,
                frame: final.frame,
                roundStart: state.startFrame,
                event: { kind: 'match.completed', result: final.result },
              });
            }
          }
        }
      },
      checkpoint(): ReaderCheckpoint {
        if (head !== through || pLen > 0) throw Error('Cannot transfer speculative observations');
        return { game: reader.game, through, seq, state: observer.snapshot() };
      },
      /**
       * Where the match stands for the player at `port`, for a clip saved now
       * (web/src/clip-notes): what the reader kept at the last confirmed look,
       * never a speculative one. Null when no match is being watched or the
       * reader can't say. Never throws.
       */
      now(port: number | null): NoteState | null {
        if (!committed.armed || !nowFn) return null;
        try {
          return nowFn(flatToMap(committed.seen), port);
        } catch {
          return null;
        }
      },
      status: () => ({ through, correctedPolls, armed: committed.armed, pending: pLen }),
    };
  }

  let results: ResultEvent[] = [];
  const observer = makeObserver(reader, (event) => results.push(event));
  if (resume) {
    validateResume(reader, resume);
    observer.restore(resume.state);
  }
  let committed = observer.snapshot();
  let through = resume?.through ?? 0;
  let seq = resume?.seq ?? 0;
  let head = through;
  let correctedPolls = 0;
  const pending = new Map<number, { state: typeof committed; results: ResultEvent[] }>();
  return {
    step(frame: number, read: Read32) {
      if (!Number.isSafeInteger(frame) || frame > head + 1 || frame <= through)
        throw Error('Discontinuous reader step ' + frame);
      if (frame <= head) {
        // Between two polls the observer has no new state to undo.
        let lastState = committed;
        let removed = false;
        for (const [f, entry] of pending) {
          if (f >= frame) {
            pending.delete(f);
            correctedPolls++;
            removed = true;
          } else {
            lastState = entry.state;
          }
        }
        if (removed) observer.restore(lastState);
      }
      head = frame;
      if (frame % RESULTS_EVERY_FRAMES !== 0) return;
      if (pending.size >= 4) throw Error('Observation history exhausted');
      results = [];
      observer.observe(frame, read);
      const state = observer.snapshot();
      pending.set(frame, { state, results });
    },
    confirm(frame: number) {
      if (!Number.isSafeInteger(frame) || frame < through || frame > head) throw Error('Invalid confirmation ' + frame);
      through = frame;
      for (const [f, { state, results }] of pending) {
        if (f > through) break;
        const first = state.startFrame === committed.startFrame ? committed.timeline.length : 0;
        committed = state;
        pending.delete(f);
        // From the confirmed look itself, so every page hears the same number with the same moment.
        const count = reader.views?.(new Map(state.seen)) ?? null;
        const views = Number.isSafeInteger(count) && count! > 0 ? { views: count! } : {};
        for (const { f: offset, ...event } of state.timeline.slice(first)) {
          publish({ seq: ++seq, frame: state.startFrame + offset, roundStart: state.startFrame, event, ...views });
        }
        for (const final of results) {
          publish({
            seq: ++seq,
            frame: final.frame,
            roundStart: state.startFrame,
            event: { kind: 'match.completed', result: final.result },
            ...views,
          });
        }
      }
    },
    checkpoint(): ReaderCheckpoint {
      if (head !== through || pending.size) throw Error('Cannot transfer speculative observations');
      return { game: reader.game, through, seq, state: observer.snapshot() };
    },
    /**
     * Where the match stands for the player at `port`, for a clip saved now
     * (web/src/clip-notes): what the reader kept at the last confirmed look,
     * never a speculative one. Null when no match is being watched or the
     * reader can't say. Never throws.
     */
    now(port: number | null): NoteState | null {
      if (!committed.armed || !reader.now) return null;
      try {
        return reader.now(new Map(committed.seen), port);
      } catch {
        return null;
      }
    },
    status: () => ({ through, correctedPolls, armed: committed.armed, pending: pending.size }),
  };
}
