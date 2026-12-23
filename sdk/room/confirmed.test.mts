import assert from 'node:assert/strict';
import test from 'node:test';
import type { GameReader } from '../results/types.ts';
import { confirmedReader, type ConfirmedEvent, type ReaderCheckpoint } from './confirmed.mts';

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
