import assert from 'node:assert/strict';
import test from 'node:test';
import { createInternalResultsObserver, createResultsObserver } from '../results/observer.ts';
import { keepRace, raceNow } from '../results/kept.ts';
import type { Mem } from '../results/memory.ts';
import type { GameReader } from '../results/types.ts';
import { confirmedReader, type ConfirmedEvent, type ReaderCheckpoint } from './confirmed.mts';
import { createMomentPlugins } from '../extensions/moments.mts';
import { createMomentHapticsPlugin } from '../extensions/moment-haptics.mts';

const reader: GameReader = {
  game: 'race',
  signature: [],
  observe(mem) {
    if (!mem.u32(4)) return { phase: 'play' };
    return {
      phase: 'final',
      result: { game: 'race', mode: 'vs', verified: false, players: [], summary: null, winners: [mem.u32(0)] },
    };
  },
  watch(mem, seen, emit) {
    const by = mem.u32(0);
    if (seen.get('leader') === by) return;
    seen.set('leader', by);
    emit({ kind: 'lead', by, on: null, n: null });
  },
};
function race(resume?: ReaderCheckpoint) {
  const events: ConfirmedEvent[] = [];
  const journal = confirmedReader(reader, (e) => events.push(e), resume);
  function run(from: number, to: number, leader: number, final = false) {
    for (let f = from; f <= to; f++) journal.step(f, (a) => (a === 0 ? leader : Number(final)));
  }
  return { events, run, ...journal };
}

test('rewinding a speculative pass restores the previous pending leader', () => {
  const r = race();
  r.run(1, 8, 0);
  r.run(9, 24, 1);
  r.confirm(7);
  assert.equal(r.events.length, 0);
  r.run(13, 23, 0);
  r.run(24, 24, 2);
  r.confirm(23);
  r.confirm(24);
  r.confirm(24);
  assert.deepEqual(
    r.events.map(({ seq, frame, event }) => [seq, frame, 'by' in event && event.by]),
    [
      [1, 8, 0],
      [2, 24, 2],
    ],
  );
  assert.deepEqual(r.status(), { through: 24, correctedPolls: 2, armed: true, pending: 0 });
});

test('an already settled provisional result can be replaced before publication', () => {
  const r = race();
  r.run(1, 8, 0);
  r.confirm(8);
  for (let frame = 16; frame <= 104; frame += 8) {
    r.run(frame - 7, frame, 0, true);
    r.confirm(frame);
  }
  r.run(105, 112, 0, true);
  assert.equal(r.events.length, 1);
  r.run(112, 112, 1, true);
  r.confirm(112);
  assert.equal(r.status().armed, true);
  for (let frame = 120; frame <= 208; frame += 8) {
    r.run(frame - 7, frame, 1, true);
    r.confirm(frame);
  }
  const finals = r.events.filter(({ event }) => event.kind === 'match.completed');
  assert.equal(finals.length, 1);
  const final = finals[0]!;
  assert.equal(final.frame, 208);
  assert.deepEqual('result' in final.event && final.event.result.winners, [1]);
  assert.equal(r.status().armed, false);
});

test('reject gaps, rewrites to published history and unbounded prediction', () => {
  const r = race();
  assert.throws(() => r.run(2, 2, 0), /Discontinuous/);
  r.run(1, 8, 0);
  r.confirm(8);
  assert.throws(() => r.run(8, 8, 0), /Discontinuous/);
  assert.throws(() => r.confirm(9), /Invalid confirmation/);
  assert.throws(() => r.confirm(7), /Invalid confirmation/);
  assert.throws(() => r.run(9, 48, 1), /exhausted/);
  assert.equal(r.events.length, 1);
});

test('resume a confirmed race without announcing the leader twice', () => {
  const source = race();
  source.run(1, 8, 1);
  assert.throws(() => source.checkpoint(), /speculative/);
  source.run(8, 8, 0);
  source.confirm(8);
  assert.equal(source.events.length, 1);
  const saved = source.checkpoint();
  const receiver = race(JSON.parse(JSON.stringify(saved)));
  receiver.run(9, 16, 0);
  receiver.confirm(16);
  assert.deepEqual(receiver.events, []);
  receiver.run(17, 24, 1);
  receiver.confirm(24);
  assert.deepEqual(receiver.events, [
    { seq: 2, frame: 24, roundStart: 8, event: { kind: 'lead', by: 1, on: null, n: null } },
  ]);
  assert.throws(() => receiver.run(24, 24, 0), /Discontinuous/);
  for (const bad of [{ game: 'other' }, { through: -1 }, { seq: 1.5 }]) {
    assert.throws(() => race({ ...saved, ...bad }), /Invalid reader checkpoint/);
  }
});

test('a finish settling during transfer keeps its original clock and publishes once', () => {
  const source = race();
  source.run(1, 8, 0);
  source.confirm(8);
  for (let frame = 16; frame <= 64; frame += 8) {
    source.run(frame - 7, frame, 0, true);
    source.confirm(frame);
  }
  const receiver = race(structuredClone(source.checkpoint()));
  for (let frame = 72; frame <= 112; frame += 8) {
    receiver.run(frame - 7, frame, 0, true);
    receiver.confirm(frame);
  }
  assert.deepEqual(
    receiver.events.map(({ seq, frame, event }) => [seq, frame, event.kind]),
    [[2, 112, 'match.completed']],
  );
  const after = race(structuredClone(receiver.checkpoint()));
  for (let frame = 120; frame <= 232; frame += 8) {
    after.run(frame - 7, frame, 0, true);
    after.confirm(frame);
  }
  assert.deepEqual(after.events, []);
});

test('a long match exceeding TIMELINE_MAX caps timeline cleanly and still publishes match.completed', () => {
  const r = race();
  let leader = 0;
  // Emit 260 distinct leader changes (> TIMELINE_MAX = 240) across a long match.
  for (let i = 1; i <= 260; i++) {
    const start = (i - 1) * 8 + 1;
    const end = i * 8;
    leader = i % 4;
    r.run(start, end, leader, false);
    r.confirm(end);
  }
  const finishStart = 260 * 8 + 1;
  for (let f = finishStart; f <= finishStart + 120; f += 8) {
    r.run(f, f + 7, leader, true);
    r.confirm(f + 7);
  }
  const finals = r.events.filter(({ event }) => event.kind === 'match.completed');
  assert.equal(finals.length, 1, 'match.completed must still publish after timeline cap');
  const finalResult = 'result' in finals[0]!.event ? finals[0]!.event.result : null;
  assert.ok(finalResult);
  assert.equal(finalResult.timelineCut, true);
  assert.equal(finalResult.timeline?.length, 240);
});

test('a clip saved now is told the last confirmed look, never a speculative one', () => {
  // A reader that keeps the leader's place for `now` (web/src/results/kept.ts keys start with "now:").
  const places: GameReader = {
    ...reader,
    keep(mem, seen) {
      seen.set('now:leader', mem.u32(0));
    },
    now: (seen, port) => {
      const leader = seen.get('now:leader');
      return leader === undefined || port === null ? null : { kind: 'race', place: leader === port ? 1 : 2, of: 2 };
    },
  };
  const journal = confirmedReader(places, () => {});
  const run = (from: number, to: number, leader: number) => {
    for (let f = from; f <= to; f++) journal.step(f, (a) => (a === 0 ? leader : 0));
  };
  assert.equal(journal.now(0), null, 'no match yet');
  run(1, 8, 0);
  assert.equal(journal.now(0), null, 'a look nobody has confirmed');
  journal.confirm(8);
  assert.deepEqual(journal.now(0), { kind: 'race', place: 1, of: 2 });
  assert.deepEqual(journal.now(1), { kind: 'race', place: 2, of: 2 });
  assert.equal(journal.now(null), null, 'nobody’s seat');
  // A predicted pass: still the confirmed place until the pass itself is confirmed.
  run(9, 16, 1);
  assert.deepEqual(journal.now(0), { kind: 'race', place: 1, of: 2 });
  journal.confirm(16);
  assert.deepEqual(journal.now(0), { kind: 'race', place: 2, of: 2 });
});

test('speculative restart rolled back preserves prior round timeline without duplicating earlier moments', () => {
  const events: ConfirmedEvent[] = [];
  const restartReader: GameReader = {
    game: 'race',
    signature: [],
    observe: () => ({ phase: 'play' }),
    watch(mem, seen, emit) {
      const round = mem.u32(4);
      const prevRound = seen.get('round');
      if (prevRound !== undefined && round !== prevRound) return 'restart';
      seen.set('round', round);
      const leader = mem.u32(0);
      if (seen.get('leader') !== leader) {
        seen.set('leader', leader);
        emit({ kind: 'lead', by: leader, on: null, n: round });
      }
    },
  };
  const journal = confirmedReader(restartReader, (e) => events.push(e));
  const stepRange = (from: number, to: number, leader: number, round: number) => {
    for (let f = from; f <= to; f++) journal.step(f, (a) => (a === 0 ? leader : round));
  };

  stepRange(1, 8, 0, 1);
  journal.confirm(8);
  stepRange(9, 16, 1, 1);
  journal.confirm(16);
  assert.equal(events.length, 2);

  // Speculatively trigger a restart at frame 24 and a moment in the speculative round.
  stepRange(17, 24, 2, 2);
  stepRange(25, 32, 3, 2);
  // Roll back to frame 20 (undoing the speculative restart at 24 and poll at 32).
  stepRange(20, 24, 2, 1);
  journal.confirm(24);
  assert.deepEqual(
    events.map(({ seq, frame, roundStart, event }) => [seq, frame, roundStart, 'by' in event ? event.by : null]),
    [
      [1, 8, 8, 0],
      [2, 16, 8, 1],
      [3, 24, 8, 2],
    ],
  );
  // Now confirm a real restart at frame 32 and verify checkpoint/resume matches.
  stepRange(25, 32, 0, 2);
  journal.confirm(32);
  assert.deepEqual(events.at(-1), {
    seq: 4,
    frame: 32,
    roundStart: 32,
    event: { kind: 'lead', by: 0, on: null, n: 2 },
  });
  const cp = journal.checkpoint();
  assert.equal(cp.state.timeline.length, 1);
  assert.equal(cp.state.startFrame, 32);
});

test('memory cache deduplicates reads across both inline slots and overflow map (>8 words)', () => {
  const reads = new Map<number, number>();
  const wideReader: GameReader = {
    game: 'wide',
    signature: [
      [0x80000000, 1],
      [0x80000004, 2],
    ],
    observe(mem) {
      let sum = 0;
      for (let i = 0; i < 16; i++) {
        const addr = 0x80000000 + i * 4;
        sum += mem.u32(addr) + mem.u16(addr) + mem.u8(addr + 3);
      }
      // Second pass over all 16 words must hit cache.
      for (let i = 0; i < 16; i++) sum += mem.u32(0x80000000 + i * 4);
      return sum > 0 ? { phase: 'play' } : { phase: 'idle' };
    },
    watch(mem, seen, emit) {
      const marker = mem.u32(0x8000003c);
      if (seen.get('m') !== marker) {
        seen.set('m', marker);
        emit({ kind: 'lap', by: 0, on: null, n: marker });
      }
    },
  };
  const events: ConfirmedEvent[] = [];
  const journal = confirmedReader(wideReader, (e) => events.push(e));
  for (let f = 1; f <= 8; f++) {
    journal.step(f, (addr) => {
      reads.set(addr, (reads.get(addr) ?? 0) + 1);
      return ((addr - 0x80000000) >>> 2) + 1;
    });
  }
  journal.confirm(8);
  assert.equal(events.length, 1);
  assert.equal(reads.size, 16);
  for (const [addr, count] of reads) {
    assert.equal(count, 1, `expected cached single read for 0x${addr.toString(16)}, got ${count}`);
  }
});

test('views() and now() receive defensive seen copies so mutating readers cannot alias snapshots or EMPTY_SEEN', () => {
  const mutatingReader: GameReader = {
    game: 'mut',
    signature: [],
    observe: () => ({ phase: 'play' }),
    watch(mem, seen, emit) {
      const n = mem.u32(0);
      if (seen.get('n') !== n) {
        seen.set('n', n);
        emit({ kind: 'lead', by: n, on: null, n });
      }
    },
    keep(mem, seen) {
      seen.set('now:leader', mem.u32(0));
    },
    views(seen) {
      const v = seen.get('n') ?? 1;
      (seen as Map<string, number>).set('now:leader', 999);
      (seen as Map<string, number>).set('poison', 1);
      return v + 1;
    },
    now(seen, port) {
      const leader = seen.get('now:leader');
      (seen as Map<string, number>).set('now:leader', 888);
      if (leader === undefined || port === null) return null;
      return { kind: 'race', place: port === leader ? 1 : 2, of: 4, lap: 1, laps: 3 };
    },
  };

  const fastEvents: ConfirmedEvent[] = [];
  const refEvents: ConfirmedEvent[] = [];
  const fast = confirmedReader(mutatingReader, (e) => fastEvents.push(e));
  const ref = confirmedReader(mutatingReader, (e) => refEvents.push(e), undefined, (r, emit) =>
    createResultsObserver(r, emit),
  );
  for (let f = 1; f <= 8; f++) {
    fast.step(f, () => 1);
    ref.step(f, () => 1);
  }
  fast.confirm(8);
  ref.confirm(8);
  assert.deepEqual(fastEvents, refEvents);
  // Repeated now() queries must see untouched committed state, never 999 or 888.
  assert.deepEqual(fast.now(1), ref.now(1));
  assert.deepEqual(fast.now(1), { kind: 'race', place: 1, of: 4, lap: 1, laps: 3 });

  // Also ensure an armed reader with empty seen cannot poison EMPTY_SEEN across instances.
  const emptySeenReader: GameReader = {
    game: 'empty-seen',
    signature: [],
    observe: () => ({ phase: 'play' }),
    now(seen) {
      (seen as Map<string, number>).set('global-poison', 42);
      return seen.size > 1 ? { kind: 'race', place: 1, of: 2, lap: 1, laps: 1 } : null;
    },
  };
  const a = confirmedReader(emptySeenReader, () => {});
  const b = confirmedReader(emptySeenReader, () => {});
  for (let f = 1; f <= 8; f++) {
    a.step(f, () => 0);
    b.step(f, () => 0);
  }
  a.confirm(8);
  b.confirm(8);
  assert.equal(a.now(0), null);
  assert.equal(b.now(0), null);
});

test('seeded differential oracle: O(1) confirmedReader matches reference observer across rewinds, rounds, caps, Unreadable, and checkpoints', () => {
  function makeRng(seed: number) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function runTrial(
    seed: number,
    opts: { equalRepeatedRounds?: boolean; capTimeline?: boolean; settleFrames?: number } = {},
  ) {
    const rng = makeRng(seed);
    const { equalRepeatedRounds = false, capTimeline = false } = opts;
    const branchCache = new Map<
      number,
      {
        phase: number;
        restart: boolean;
        score: number;
        leader: number;
        lap: number;
        views: number;
        unreadable: boolean;
        sigBad: boolean;
        passingBurst: boolean;
      }
    >();
    let branchId = 0;

    function frameState(branch: number, frame: number) {
      const key = branch * 100000 + frame;
      const hit = branchCache.get(key);
      if (hit) return hit;
      const r = makeRng(seed ^ (branch * 2654435761) ^ (frame * 2246822519));
      let phase = 1;
      if (equalRepeatedRounds) {
        const cycle = frame % 152;
        phase = cycle < 8 ? 0 : cycle < 40 ? 1 : 2;
      } else {
        const cycle = frame % 240;
        phase = cycle < 8 ? 0 : cycle < 120 ? 1 : 2;
      }
      const st = {
        phase,
        restart: !equalRepeatedRounds && phase === 1 && r() < 0.09,
        score: equalRepeatedRounds ? frame % 152 : ((frame >> 3) + branch) & 0xff,
        leader: equalRepeatedRounds ? (frame >> 4) & 3 : Math.floor(r() * 4),
        lap: 1 + ((frame >> 5) % 3),
        views: (branch + (frame >> 4)) % 3 === 0 ? 4 : 2,
        unreadable: !equalRepeatedRounds && r() < 0.04,
        sigBad: !equalRepeatedRounds && r() < 0.03,
        passingBurst: !equalRepeatedRounds && r() < 0.25,
      };
      branchCache.set(key, st);
      return st;
    }

    const diffReader: GameReader = {
      game: 'diff-oracle',
      signature: [[0x80000000, 0x12345678]],
      passing: new Set(['hint']),
      observe(mem, memo) {
        const phase = mem.u32(0x80000004);
        const score = mem.u32(0x80000008);
        memo.set('lastScore', score);
        if (phase === 0) return { phase: 'idle' };
        if (phase === 1) return { phase: 'play' };
        return {
          phase: 'final',
          result: {
            game: 'diff-oracle',
            mode: 'vs',
            verified: false,
            players: [
              { port: 0, place: 1, score: equalRepeatedRounds ? 100 : score },
              { port: 1, place: 2, score: 50 },
            ],
            summary: null,
            winners: [0],
          },
        };
      },
      watch(mem, seen, emit) {
        const restart = mem.u32(0x8000000c);
        const leader = mem.u32(0x80000010);
        const score = mem.u32(0x80000008);
        const passingBurst = mem.u32(0x80000024);
        if (restart === 1 && seen.get('restartedAt') !== score) {
          seen.set('restartedAt', score);
          return 'restart';
        }
        const prev = seen.get('leader');
        if (prev !== leader) {
          seen.set('leader', leader);
          emit({ kind: 'lead', by: leader, on: prev ?? null, n: score });
        }
        if (capTimeline) {
          for (let k = 0; k < 25; k++) emit({ kind: 'ko', by: leader, on: (leader + 1) & 3, n: k });
        }
        if (passingBurst === 1) emit({ kind: 'hint', by: leader, on: null, n: score });
      },
      keep(mem, seen) {
        seen.set('now:leader', mem.u32(0x80000010));
        seen.set('now:lap', mem.u32(0x80000014));
        seen.set('views', mem.u32(0x80000018));
      },
      views: (seen) => seen.get('views') ?? null,
      now(seen, port) {
        const leader = seen.get('now:leader');
        const lap = seen.get('now:lap');
        if (leader === undefined || port === null) return null;
        return { kind: 'race', place: port === leader ? 1 : 2, of: 4, lap: lap ?? 1, laps: 3 };
      },
    };

    const makeRead32 = (branch: number, frame: number) => {
      const st = frameState(branch, frame);
      return (addr: number): number | null => {
        if (addr === 0x80000000) return st.sigBad ? 0 : 0x12345678;
        if (st.unreadable && addr === 0x80000004) return null; // triggers Unreadable inside observe
        switch (addr) {
          case 0x80000004:
            return st.phase;
          case 0x80000008:
            return st.score;
          case 0x8000000c:
            return st.restart ? 1 : 0;
          case 0x80000010:
            return st.leader;
          case 0x80000014:
            return st.lap;
          case 0x80000018:
            return st.views;
          case 0x80000024:
            return st.passingBurst ? 1 : 0;
          default:
            return 0;
        }
      };
    };

    const fastEvents: ConfirmedEvent[] = [];
    const refEvents: ConfirmedEvent[] = [];
    let fast = confirmedReader(diffReader, (e) => fastEvents.push(structuredClone(e)));
    let ref = confirmedReader(diffReader, (e) => refEvents.push(structuredClone(e)), undefined, (r, emit) =>
      createResultsObserver(r, emit),
    );
    let through = 0;
    let head = 0;

    for (let op = 0; op < 420; op++) {
      const action = rng();
      if (action < 0.62) {
        const nextFrame = head + 1;
        const read = makeRead32(branchId, nextFrame);
        let errFast: string | null = null;
        let errRef: string | null = null;
        try {
          fast.step(nextFrame, read);
        } catch (e) {
          errFast = (e as Error).message;
        }
        try {
          ref.step(nextFrame, read);
        } catch (e) {
          errRef = (e as Error).message;
        }
        assert.equal(errFast, errRef, `seed=${seed} op=${op} step(${nextFrame}) error mismatch`);
        if (errFast === null) {
          head = nextFrame;
        } else {
          // Recover from pending-limit throw by confirming one poll window.
          const target = Math.min(head, through + 8);
          fast.confirm(target);
          ref.confirm(target);
          through = target;
        }
      } else if (action < 0.8 && head > through) {
        // Nested rewind over poll and round boundaries onto a new speculative branch.
        const target = through + 1 + Math.floor(rng() * (head - through));
        branchId++;
        const read = makeRead32(branchId, target);
        fast.step(target, read);
        ref.step(target, read);
        head = target;
      } else if (action < 0.94 && head > through) {
        const target = through + Math.floor(rng() * (head - through + 1));
        fast.confirm(target);
        ref.confirm(target);
        through = target;
      } else if (head === through) {
        const cpFast = fast.checkpoint();
        const cpRef = ref.checkpoint();
        assert.deepEqual(cpFast, cpRef, `seed=${seed} op=${op} checkpoint mismatch`);
        const cpF2 = structuredClone(cpFast);
        const cpR2 = structuredClone(cpRef);
        fast = confirmedReader(diffReader, (e) => fastEvents.push(structuredClone(e)), cpF2);
        ref = confirmedReader(diffReader, (e) => refEvents.push(structuredClone(e)), cpR2, (r, emit) =>
          createResultsObserver(r, emit),
        );
        // Mutate previously handed-out checkpoint copies after resume.
        cpF2.state.timeline.push({ f: 9999, kind: 'poison', by: null, on: null, n: null });
        cpR2.state.timeline.push({ f: 9999, kind: 'poison', by: null, on: null, n: null });
        cpF2.state.seen.push(['poison', 1]);
        cpR2.state.seen.push(['poison', 1]);
      }

      assert.deepEqual(fast.status(), ref.status(), `seed=${seed} op=${op} status mismatch`);
      for (const port of [0, 1, 2, null]) {
        assert.deepEqual(fast.now(port), ref.now(port), `seed=${seed} op=${op} now(${port}) mismatch`);
      }
      assert.deepEqual(fastEvents, refEvents, `seed=${seed} op=${op} events mismatch`);
    }
  }

  for (let s = 1; s <= 15; s++) runTrial(s);
  for (let s = 101; s <= 106; s++) runTrial(s, { equalRepeatedRounds: true });
  for (let s = 201; s <= 205; s++) runTrial(s, { capTimeline: true });

  // Explicit rewind across the TIMELINE_MAX (240) boundary: cut must revert from true back to false.
  let burst = 0;
  const capReader: GameReader = {
    game: 'cap-rewind',
    signature: [],
    observe: () => ({ phase: 'play' }),
    watch(_mem, _seen, emit) {
      for (let i = 0; i < burst; i++) emit({ kind: 'ko', by: 0, on: 1, n: i });
    },
  };
  const fEv: ConfirmedEvent[] = [];
  const rEv: ConfirmedEvent[] = [];
  const fC = confirmedReader(capReader, (e) => fEv.push(e));
  const rC = confirmedReader(capReader, (e) => rEv.push(e), undefined, (r, emit) => createResultsObserver(r, emit));
  // Frame 8: emit 239 kept moments (below cap), confirm.
  burst = 239;
  for (let f = 1; f <= 8; f++) {
    fC.step(f, () => 0);
    rC.step(f, () => 0);
  }
  fC.confirm(8);
  rC.confirm(8);
  // Frame 16: speculatively emit 5 moments -> overflows 240, sets cut = true!
  burst = 5;
  for (let f = 9; f <= 16; f++) {
    fC.step(f, () => 0);
    rC.step(f, () => 0);
  }
  // Rewind to frame 16 with burst = 1 -> exactly 240 kept moments, cut MUST revert to false!
  burst = 1;
  fC.step(16, () => 0);
  rC.step(16, () => 0);
  fC.confirm(16);
  rC.confirm(16);
  assert.deepEqual(fC.checkpoint(), rC.checkpoint());
  assert.equal(fC.checkpoint().state.cut, false, 'cut must revert to false after rewinding below TIMELINE_MAX');
  assert.equal(fEv.length, 240);
  assert.deepEqual(fEv, rEv);
});

test('replaying an equal-valued map restores iteration order for reader tie breaks', () => {
  const events: ConfirmedEvent[] = [];
  const journal = confirmedReader({
    ...reader,
    watch(mem, seen, emit) {
      if (!seen.size) {
        seen.set('a', 1);
        seen.set('b', 2);
        return;
      }
      if (mem.u32(0)) {
        seen.delete('a');
        seen.set('a', 1);
      }
      emit({ kind: 'lead', by: seen.values().next().value!, on: null, n: null });
    },
  }, (e) => events.push(e));
  for (let f = 1; f <= 8; f++) journal.step(f, () => 0);
  journal.confirm(8);
  for (let f = 9; f <= 16; f++) journal.step(f, () => 1);
  journal.step(16, () => 0);
  journal.confirm(16);
  assert.deepEqual(events.map(({ event }) => 'by' in event && event.by), [1]);
  assert.deepEqual(journal.checkpoint().state.seen, [['a', 1], ['b', 2]]);
});

test('tracked seen/memo snapshots stay isolated across rollback re-mutations, 4-slot ring wraparound, and reentrant status()', () => {
  const seenSnapshots: Array<[number, number]> = [];
  let pendingDuringPublish: number[] = [];
  let journal!: ReturnType<typeof confirmedReader>;
  const r: GameReader = {
    game: 'track',
    signature: [],
    observe: () => ({ phase: 'play' }),
    watch(mem, seen, emit) {
      const val = mem.u32(0);
      // Repeated identical writes must not alter snapshot or order; rollback + new write must get distinct version.
      seen.set('fixed', 42);
      if (seen.get('v') !== val) {
        seen.set('v', val);
        emit({ kind: 'lead', by: val, on: null, n: val });
      }
    },
    views: (seen) => {
      // Mutating the defensive copy passed to views() must never poison committed or pending snapshots.
      const v = seen.get('v') ?? -1;
      seen.set('v', 999);
      seen.delete('fixed');
      seenSnapshots.push([v, seen.size]);
      return 4;
    },
  };
  const published: ConfirmedEvent[] = [];
  journal = confirmedReader(r, (ev) => {
    pendingDuringPublish.push(journal.status().pending);
    published.push(ev);
  });

  // Exercise 4-slot ring wraparound across 12 sequential speculative/rollback/confirm cycles.
  let f = 1;
  for (let cycle = 0; cycle < 12; cycle++) {
    const start = f;
    // Push 3 speculative polls with value A.
    for (let k = 0; k < 24; k++) journal.step(f++, () => cycle * 10 + 1);
    assert.equal(journal.status().pending, 3);
    // Rewind 2 polls and write a distinct value B (must not collide with discarded speculative version).
    const rewindTo = start + 8;
    for (let rf = rewindTo; rf < start + 24; rf++) journal.step(rf, () => cycle * 10 + 2);
    assert.equal(journal.status().pending, 3);
    // Confirm 2 polls at once, verifying status().pending decrements before each publish.
    journal.confirm(start + 15);
    assert.equal(journal.status().pending, 1);
    journal.confirm(start + 23);
    assert.equal(journal.status().pending, 0);
  }
  // Every cycle emits at poll 1 (cycle*10+1) and poll 2 (cycle*10+2), poll 3 has no change.
  assert.equal(published.length, 24);
  assert.equal(seenSnapshots.length, 24);
  // During the first publish of each 2-poll confirm, 2 pending entries remain (1 confirmed + 1 unconfirmed).
  for (let i = 0; i < 12; i++) {
    assert.equal(pendingDuringPublish[i * 2], 2);
    assert.equal(pendingDuringPublish[i * 2 + 1], 1);
    assert.equal(seenSnapshots[i * 2]![0], i * 10 + 1);
    assert.equal(seenSnapshots[i * 2 + 1]![0], i * 10 + 2);
  }
  const cp = journal.checkpoint();
  assert.deepEqual(cp.state.seen, [
    ['fixed', 42],
    ['v', 112],
  ]);
});

test('TrackedMap getOrInsert/getOrInsertComputed mutations roll back cleanly and unchanged keepRace polls reuse snapshot map', () => {
  type UpsertMap = Map<string, number> & {
    getOrInsert(key: string, defaultValue: number): number;
    getOrInsertComputed(key: string, callback: (key: string) => number): number;
  };
  let mode: 'speculative' | 'clean' = 'speculative';
  const r: GameReader = {
    game: 'upsert',
    signature: [],
    observe: () => ({ phase: 'play' }),
    watch(mem, seen, emit) {
      const m = seen as UpsertMap;
      if (mem.u32(0) === 1) {
        const a = m.getOrInsert('specA', 10);
        const b = m.getOrInsertComputed('specB', () => 20);
        emit({ kind: 'lead', by: a + b, on: null, n: null });
      }
    },
    keep(_mem, seen) {
      keepRace(seen, 4, 3, [
        { port: 0, place: 1, lap: 2 },
        { port: 1, place: 2, lap: 2 },
      ]);
    },
    now: raceNow,
  };

  // 1. Rollback must discard speculative getOrInsert / getOrInsertComputed keys.
  const published: ConfirmedEvent[] = [];
  const journal = confirmedReader(r, (ev) => published.push(ev));
  for (let f = 1; f <= 8; f++) journal.step(f, () => 0);
  journal.confirm(8);
  // Speculative poll at frame 16 inserts specA and specB via getOrInsert*.
  for (let f = 9; f <= 16; f++) journal.step(f, () => (mode === 'speculative' ? 1 : 0));
  // Roll back to frame 12 and re-run without inserting specA/specB.
  mode = 'clean';
  for (let f = 12; f <= 16; f++) journal.step(f, () => 0);
  journal.confirm(16);
  assert.equal(published.length, 0);
  const seenKeys = new Map(journal.checkpoint().state.seen);
  assert.equal(seenKeys.has('specA'), false, 'speculative getOrInsert key must be removed on rollback');
  assert.equal(seenKeys.has('specB'), false, 'speculative getOrInsertComputed key must be removed on rollback');
  assert.deepEqual(journal.now(0), { kind: 'race', place: 1, of: 4, lap: 2, laps: 3 });

  // 2. Unchanged keepRace polls delete + re-insert identical keys and must reuse the previous snapshot Map.
  const obs = createInternalResultsObserver(r, () => {});
  obs.observe(8, () => 0);
  const snap1 = obs.snapshotLight();
  obs.observe(16, () => 0);
  const snap2 = obs.snapshotLight(snap1);
  assert.equal(snap2.seen, snap1.seen, 'unchanged keepRace poll must reuse prior seen Map snapshot');
  assert.equal(snap2, snap1, 'unchanged keepRace poll must reuse prior LightObserverSnapshot');
});

test('each observer poll receives a distinct Mem identity safe for WeakMap caches and post-poll reads', () => {
  const seenMems = new WeakMap<Mem, number>();
  const captured: Mem[] = [];
  let pollNum = 0;
  const r: GameReader = {
    game: 'weakmap',
    signature: [],
    observe(mem) {
      pollNum++;
      assert.equal(seenMems.has(mem), false, 'every poll must receive a distinct Mem object');
      seenMems.set(mem, pollNum);
      captured.push(mem);
      assert.equal(mem.u32(0), pollNum * 100);
      return { phase: 'play' };
    },
    watch(mem) {
      assert.equal(seenMems.get(mem), pollNum, 'watch and observe in the same poll share the same Mem');
      assert.equal(mem.u32(0), pollNum * 100);
    },
  };
  const journal = confirmedReader(r, () => {});
  let val = 100;
  for (let f = 1; f <= 8; f++) journal.step(f, () => val);
  journal.confirm(8);
  val = 200;
  for (let f = 9; f <= 16; f++) journal.step(f, () => val);
  journal.confirm(16);

  assert.equal(captured.length, 2);
  assert.notEqual(captured[0], captured[1]);
  // Reading a cached word from an earlier poll's Mem still returns that poll's value without throwing.
  assert.equal(captured[0]!.u32(0), 100);
  assert.equal(captured[1]!.u32(0), 200);
});

test('Mem accessors support destructured detached calls', () => {
  let observed = 0;
  const r: GameReader = {
    game: 'detached-mem',
    signature: [],
    observe({ u8, s8, u16, s16, u32, s32, ptr }) {
      assert.equal(u32(0), 0x80001234);
      assert.equal(s32(0), 0x80001234 | 0);
      assert.equal(u16(0), 0x8000);
      assert.equal(s16(0), -0x8000);
      assert.equal(u8(0), 0x80);
      assert.equal(s8(0), -128);
      assert.equal(ptr(0), 0x80001234);
      observed++;
      return { phase: 'play' };
    },
  };
  const journal = confirmedReader(r, () => {});
  for (let f = 1; f <= 8; f++) journal.step(f, () => 0x80001234);
  journal.confirm(8);
  assert.equal(observed, 1);
});

test('Smi-keyed Mem cache distinguishes high-bit addresses and TrackedMap preserves Object.is(-0, +0) semantics', () => {
  const reads = new Map<number, number>();
  const r: GameReader = {
    game: 'hi-addr',
    signature: [
      [0x80000000, 0x11111111],
      [0x00000000, 0x22222222],
    ],
    observe(mem) {
      assert.equal(mem.u32(0x80000000), 0x11111111);
      assert.equal(mem.u32(0x00000000), 0x22222222);
      assert.equal(mem.u32(0xfffffffc), 0x33333333);
      assert.equal(mem.u8(0xfffffffc), 0x33);
      return { phase: 'play' };
    },
    watch(mem, seen, emit) {
      const flag = mem.u32(0x80000010);
      seen.set('z', flag === 0 ? 0 : -0);
      emit({ kind: 'lead', by: Object.is(seen.get('z'), -0) ? 1 : 0, on: null, n: null });
    },
  };
  const events: ConfirmedEvent[] = [];
  const journal = confirmedReader(r, (e) => events.push(e));
  let flag = 0;
  const read32 = (addr: number) => {
    reads.set(addr, (reads.get(addr) ?? 0) + 1);
    if (addr === 0x80000000) return 0x11111111;
    if (addr === 0x00000000) return 0x22222222;
    if (addr === 0xfffffffc) return 0x33333333;
    if (addr === 0x80000010) return flag;
    return 0;
  };
  for (let f = 1; f <= 8; f++) journal.step(f, read32);
  journal.confirm(8);
  // Speculatively write -0, then roll back to +0: -0 must not alias +0 in TrackedMap.
  flag = 1;
  for (let f = 9; f <= 16; f++) journal.step(f, read32);
  flag = 0;
  journal.step(16, read32);
  journal.confirm(16);
  assert.deepEqual(
    events.map((e) => ('by' in e.event ? e.event.by : null)),
    [0, 0],
  );
  assert.equal(Object.is(new Map(journal.checkpoint().state.seen).get('z'), 0), true);
  assert.equal(reads.get(0x80000000), 3);
  assert.equal(reads.get(0x00000000), 3);
  assert.equal(reads.get(0xfffffffc), 3);
});

test('reader methods preserve `this` receiver and tolerate undefined observations in both observer and confirmedReader', () => {
  class StatefulReader implements GameReader {
    readonly game = 'stateful';
    readonly signature = [] as const;
    private readonly tag = 7;
    observeCalls = 0;
    watchCalls = 0;
    keepCalls = 0;
    viewsCalls = 0;
    nowCalls = 0;

    observe(mem: Mem) {
      assert.equal(this.tag, 7);
      this.observeCalls++;
      if (mem.u32(0) === 99) return undefined as unknown as ReturnType<GameReader['observe']>;
      return { phase: 'play' as const };
    }

    watch(mem: Mem, seen: Map<string, number>, emit: (m: { kind: string; by: number | null; on: number | null; n: number | null }) => void) {
      assert.equal(this.tag, 7);
      this.watchCalls++;
      const v = mem.u32(0);
      if (seen.get('v') !== v) {
        seen.set('v', v);
        emit({ kind: 'lead', by: v, on: null, n: this.tag });
      }
    }

    keep(_mem: Mem, seen: Map<string, number>) {
      assert.equal(this.tag, 7);
      this.keepCalls++;
      seen.set('now:tag', this.tag);
    }

    views(seen: ReadonlyMap<string, number>) {
      assert.equal(this.tag, 7);
      this.viewsCalls++;
      return seen.has('v') ? 2 : null;
    }

    now(seen: ReadonlyMap<string, number>, _port: number | null) {
      assert.equal(this.tag, 7);
      this.nowCalls++;
      return seen.get('now:tag') === 7 ? { kind: 'score' as const, scores: [7, 0] } : null;
    }
  }

  const r1 = new StatefulReader();
  const obs = createResultsObserver(r1, () => {});
  obs.observe(8, () => 99); // undefined observation must not throw
  obs.observe(16, () => 1);
  assert.deepEqual(obs.now(0), { kind: 'score', scores: [7, 0] });
  assert.ok(r1.observeCalls === 2 && r1.watchCalls === 1 && r1.keepCalls === 1 && r1.nowCalls === 1);

  const r2 = new StatefulReader();
  const published: ConfirmedEvent[] = [];
  const journal = confirmedReader(r2, (ev) => published.push(ev));
  for (let f = 1; f <= 8; f++) journal.step(f, () => 99);
  journal.confirm(8);
  assert.equal(published.length, 0);
  for (let f = 9; f <= 16; f++) journal.step(f, () => 2);
  journal.confirm(16);
  assert.equal(published.length, 1);
  assert.equal(published[0]!.views, 2);
  assert.deepEqual(journal.now(0), { kind: 'score', scores: [7, 0] });
  assert.ok(
    r2.observeCalls === 2 && r2.watchCalls === 1 && r2.keepCalls === 1 && r2.viewsCalls === 1 && r2.nowCalls === 1,
  );
});

test('reader-supplied extra moment fields (haptic: false, custom haptic cues, custom metadata) survive confirmedReader to moment-haptics end to end', () => {
  const r: GameReader = {
    game: 'haptic-e2e',
    signature: [],
    observe(mem) {
      if (mem.u32(4) === 1) {
        return {
          phase: 'final',
          result: { game: 'haptic-e2e', mode: 'vs', verified: true, players: [], summary: null, winners: [0] },
        };
      }
      return { phase: 'play' };
    },
    watch(mem, seen, emit) {
      const step = mem.u32(0);
      if (seen.get('step') === step) return;
      seen.set('step', step);
      if (step === 1) {
        // Explicit haptic: false opt-out on a default-mapped moment kind ('tackle').
        emit({ kind: 'tackle', by: 0, on: 1, n: null, haptic: false } as unknown as Parameters<typeof emit>[0]);
      } else if (step === 2) {
        // Explicit custom string cue + extra metadata.
        emit({ kind: 'custom-smash', by: 0, on: 1, n: 42, haptic: 'ko', tag: 'big' } as unknown as Parameters<typeof emit>[0]);
      } else if (step === 3) {
        // Explicit object cue targeting seat 2.
        emit({
          kind: 'custom-ping',
          by: 0,
          on: 1,
          n: null,
          haptic: { kind: 'tap', target: 2 },
        } as unknown as Parameters<typeof emit>[0]);
      }
    },
  };

  const hapticsFired: Array<{ kind: string; seat: number | null }> = [];
  const bus = createMomentPlugins({
    matchId: 'e2e-haptic',
    game: 'haptic-e2e',
    onHaptic: (req) => hapticsFired.push({ kind: req.kind, seat: req.seat }),
  });
  bus.register(createMomentHapticsPlugin());

  const confirmed: ConfirmedEvent[] = [];
  const journal = confirmedReader(r, (ev) => {
    confirmed.push(ev);
    if (ev.event.kind !== 'match.completed') bus.receive(ev, 'live');
  });

  let step = 1;
  let final = 0;
  const read = (addr: number) => (addr === 0 ? step : final);
  for (let f = 1; f <= 8; f++) journal.step(f, read);
  journal.confirm(8);
  step = 2;
  for (let f = 9; f <= 16; f++) journal.step(f, read);
  journal.confirm(16);
  step = 3;
  for (let f = 17; f <= 24; f++) journal.step(f, read);
  journal.confirm(24);
  final = 1;
  for (let f = 25; f <= 128; f++) {
    journal.step(f, read);
    if (f % 8 === 0) journal.confirm(f);
  }

  assert.equal((confirmed[0]!.event as Record<string, unknown>).haptic, false);
  assert.equal((confirmed[1]!.event as Record<string, unknown>).haptic, 'ko');
  assert.equal((confirmed[1]!.event as Record<string, unknown>).tag, 'big');
  assert.deepEqual((confirmed[2]!.event as Record<string, unknown>).haptic, { kind: 'tap', target: 2 });
  assert.deepEqual(hapticsFired, [
    { kind: 'ko', seat: 1 },
    { kind: 'tap', seat: 2 },
  ]);
  const completed = confirmed.find((c) => c.event.kind === 'match.completed');
  assert.ok(completed && completed.event.kind === 'match.completed');
  assert.equal((completed.event.result.timeline?.[1] as Record<string, unknown>)?.tag, 'big');
  bus.close();
});
