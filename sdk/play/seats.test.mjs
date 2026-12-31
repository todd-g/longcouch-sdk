import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inputHistory, readGrid, deliverFrames, gridStats, resetSeat, seatState, position } from './seats.mjs';
import { sanitize } from './metrics.mjs';
import { ZERO_INPUT as ZERO } from '../pad.ts';

const pad = (lx) => ({ ...ZERO, buttons: 1, lx });
const grid = () =>
  [4, 2, 3].map((n) => ({
    ...seatState(n),
    channel: { queued: 1 },
    pad: pad(n),
    live: true,
    connected: true,
    lastPad: 0,
  }));
test('order is by N64 port, independent of connection order or stale pads', () => {
  const peers = grid();
  assert.deepEqual(readGrid(pad(1), peers, 99, 299), [1, 2, 3, 4].map(pad));
  peers[2].lastPad = 1;
  assert.deepEqual(readGrid(pad(1), peers, 99, 300), [pad(1), ZERO, pad(3), ZERO]);
  resetSeat(peers[1], false, []);
  const row = readGrid(pad(1), peers, 99, 300);
  assert.equal(row[1].buttons, 1);
  assert.deepEqual(row.slice(2), [pad(3), ZERO]);
  assert.deepEqual(row, readGrid(pad(1), peers, 99, 300));
  assert.deepEqual(
    [1, 2, 3, 4].map((n) => position(4, n)),
    ['top left', 'top right', 'bottom left', 'bottom right'],
  );
});
test('backpressure or a disconnected player stalls only that delivery cursor', () => {
  const [slow, fast, offline] = grid();
  const history = Array.from({ length: 425 }, (_, i) => [i]);
  offline.connected = false;
  slow.channel.send = () => false;
  const writes = [];
  fast.channel.send = (m) => {
    writes.push(m);
    return true;
  };
  for (const p of [slow, fast, offline]) deliverFrames(p, history);
  assert.deepEqual([slow.reader, fast.reader, offline.reader], [0, 400, 0]);
  deliverFrames(fast, history);
  assert.deepEqual(
    writes.map((m) => m.from),
    [0, 100, 200, 300, 400],
  );
  assert.deepEqual(
    writes.flatMap((m) => m.rows),
    history,
  );
  slow.channel.send = ({ from }) => from < 100;
  deliverFrames(slow, history);
  assert.equal(slow.reader, 100);
});
test('drift, checks and queue measurements stay with the right seat across replacements', () => {
  const peers = grid();
  for (const p of peers) {
    resetSeat(p, true, [
      [1, 'a', false],
      [600, 'b', true],
    ]);
    p.compare.record(1, 1, p.number === 3 ? 'wrong' : 'a');
    p.compare.record(1, 600, 'b', true);
    p.live = true;
    p.lastPad = 200;
    p.lead = p.number;
    p.rttMs = p.number * 2;
  }
  const result = sanitize({ phase: 'play', ...gridStats(peers, 210, 600) });
  assert.deepEqual(
    [result.connectedSeats, result.compared, result.fullChecks, result.mismatches, result.firstMismatch],
    [4, 3, 3, 1, 1],
  );
  assert.equal(result.p3FirstMismatch, 1);
  assert.equal(result.p2FirstMismatch, undefined);
  assert.equal(result.p4RttMs, 8);
  assert.equal(result.p3Ram, 1);
  resetSeat(peers[2], false, []);
  const next = gridStats(peers, 220, 620);
  assert.equal(next.connectedSeats, 3);
  assert.equal(next.fullChecks, 2);
  assert.equal(next.firstMismatch, undefined);
  assert.equal(next.p3Live, 0);
  assert.equal(next.p2Live, 1);
});

test('compact frames preserve both sticks and reject incomplete or invalid axes', async () => {
  const { pack, unpack, valid } = await import('./seats.mjs');
  for (const input of [ZERO, pad(-42), { ...pad(0), cx: 83, cy: -83 }, { ...pad(7), cy: 1 }]) {
    const row = pack(input);
    assert.equal(valid(row), true);
    assert.deepEqual(unpack(row), input);
    assert.equal(row.length, input.cx || input.cy ? 5 : 3);
  }
  for (const row of [null, [1, 2], [1, 0, 0, 0], [1, 0, 0, -84, 0], [1, 0, 0, 0, 0.5], [65536, 0, 0], [1, '1', 0]])
    assert.equal(valid(row), false);
});

test('locked room frees a ten-minute tape without skipping the slow reader or guest backlog', () => {
  const host = inputHistory(),
    guest = inputHistory();
  const peers = grid();
  const [slow, fast, gone] = peers;
  gone.connected = false;
  fast.channel.send = () => true;
  for (let f = 0; f < 36000; f++) {
    host.push([f]);
    slow.channel.send = ({ from, rows }) => {
      if (f % 8 !== 7) return false;
      assert.equal(from, guest.length);
      guest.push(...rows);
      return true;
    };
    for (const peer of peers) deliverFrames(peer, host);
    host.release(f + 1, peers);
    if (f >= 8) {
      assert.equal(guest.at(f - 8)[0], f - 8);
      guest.release(f - 7);
    }
    assert.ok(host.retained < 68 && guest.retained < 68);
  }
  assert.equal(guest.length, 36000);
  assert.equal(guest.at(35999)[0], 35999);
  assert.throws(() => host.slice(0, 1), /behind/);
});

test('brief guest button tap latched between host ticks is delivered for exactly one frame', () => {
  const peer = seatState(2);
  peer.connected = peer.live = true;
  peer.lastPad = 100;
  // Tap arrives and releases before the host samples the tick.
  peer.pad = { ...ZERO, buttons: 1 };
  peer.latchedButtons |= 1;
  peer.pad = ZERO;
  const first = readGrid(ZERO, [peer], 10, 110, false);
  assert.equal(first[1].buttons, 1);
  assert.equal(peer.latchedButtons, 0);
  const second = readGrid(ZERO, [peer], 11, 126, false);
  assert.equal(second[1].buttons, 0);
});

test('optional frame metadata follows the accepted batch on retry and cannot replace controller rows', () => {
  const peer = { connected: true, reader: 0, channel: { send: (m) => sent.push(m) > 1 } };
  const sent = [];
  const history = Array.from({ length: 102 }, (_, i) => [i]);
  const metadata = (from, end) => ({ range: [from, end], rows: [], type: 'other' });
  deliverFrames(peer, history, metadata);
  assert.equal(peer.reader, 0);
  deliverFrames(peer, history, metadata);
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent.map((m) => m.range), [[0, 100], [0, 100], [100, 102]]);
  assert.equal(sent[2].type, 'frames');
  assert.deepEqual(sent.flatMap((m, i) => i ? m.rows : []), history);
  assert.equal(peer.reader, 102);
});

test('inputHistory ring buffer handles wraparound, large backlog catch-up, shrink, and boundary queries', () => {
  const hist = inputHistory();
  assert.equal(hist.first, 0);
  assert.equal(hist.length, 0);
  assert.equal(hist.retained, 0);
  assert.equal(hist.at(0), undefined);
  assert.deepEqual(hist.slice(0, 10), []);

  // Grow past initial capacity (128 -> 2048+), wrap around head, then drain to trigger shrink.
  for (let i = 0; i < 1500; i++) hist.push([i]);
  assert.equal(hist.length, 1500);
  assert.equal(hist.retained, 1500);
  assert.deepEqual(hist.slice(1495, 1505), [[1495], [1496], [1497], [1498], [1499]]);
  assert.equal(hist.at(-1), undefined);
  assert.equal(hist.at(1500), undefined);
  assert.equal(hist.at(1.5), undefined);

  // Release incrementally in chunks of 100 across wraparound and shrink thresholds.
  for (let c = 100; c <= 1400; c += 100) {
    hist.release(c);
    assert.equal(hist.first, c);
    assert.equal(hist.length, 1500);
    assert.equal(hist.retained, 1500 - c);
    assert.equal(hist.at(c - 1), undefined);
    assert.deepEqual(hist.at(c), [c]);
    assert.deepEqual(hist.slice(c, c + 3), [[c], [c + 1], [c + 2]]);
  }

  // Push again after shrinking to force wraparound across the new smaller buffer.
  for (let i = 1500; i < 1900; i += 4) hist.push([i], [i + 1], [i + 2], [i + 3]);
  hist.release(1800);
  assert.equal(hist.first, 1800);
  assert.equal(hist.retained, 100);
  assert.deepEqual(hist.slice(1800, 1805), [[1800], [1801], [1802], [1803], [1804]]);
  assert.deepEqual(hist.slice(1895, 1905), [[1895], [1896], [1897], [1898], [1899]]);
  assert.throws(() => hist.slice(1799, 1805), /behind/);

  // Releasing past retained length empties buffer cleanly.
  hist.release(2000);
  assert.equal(hist.first, 2000);
  assert.equal(hist.retained, 0);
  assert.equal(hist.length, 2000);
  assert.equal(hist.at(2000), undefined);
});

test('comparisons numeric keying keeps tick/ram separate, evicts FIFO past 2048, and handles frame 0 mismatches', async () => {
  const { comparisons, distribution } = await import('./metrics.mjs');
  const cmp = comparisons();
  // Same frame with full=false vs full=true never collides
  cmp.record(0, 0, 'tick-a', false);
  cmp.record(0, 0, 'ram-a', true);
  cmp.record(1, 0, 'tick-b', false);
  cmp.record(1, 0, 'ram-a', true);
  assert.equal(cmp.counts.compared, 1);
  assert.equal(cmp.counts.mismatches, 1);
  assert.equal(cmp.counts.firstMismatch, 0);
  assert.equal(cmp.counts.fullChecks, 1);
  assert.equal(cmp.counts.fullMismatch, 0);
  // Duplicate same-side record does not double count
  cmp.record(0, 10, 'x', false);
  cmp.record(0, 10, 'y', false);
  cmp.record(1, 10, 'x', false);
  assert.equal(cmp.counts.compared, 2);
  assert.equal(cmp.counts.mismatches, 1);
  // FIFO eviction past 2048 pending entries drops oldest entry (frame 100)
  for (let f = 100; f < 2200; f++) cmp.record(0, f, 'h', false);
  cmp.record(1, 100, 'mismatch', false); // frame 100 was evicted so treated as new pending
  assert.equal(cmp.counts.compared, 2);
  cmp.record(1, 2199, 'h', false); // newest still present
  assert.equal(cmp.counts.compared, 3);

  // distribution handles empty, exact budget boundary, and over-budget samples
  assert.deepEqual(distribution([]), { steps: 0, p50: 0, p95: 0, p99: 0, worst: 0, overBudget: 0 });
  const d = distribution([20, 10, 16.6, 16.7, 5]);
  assert.equal(d.steps, 5);
  assert.equal(d.p50, 16.6);
  assert.equal(d.worst, 20);
  assert.equal(d.overBudget, 2);
});

test('comparisons ring64 + spillover matches accurately across 0, 8, 24, and 100-frame leads', async () => {
  const { comparisons } = await import('./metrics.mjs');
  for (const lead of [0, 8, 24, 100]) {
    const cmp = comparisons();
    for (let f = 0; f < 300; f++) {
      cmp.record(0, f, f === 150 ? 'bad-a' : 'h' + f, false);
      if (f >= lead) {
        const gf = f - lead;
        cmp.record(1, gf, gf === 150 ? 'bad-b' : 'h' + gf, false);
      }
    }
    for (let gf = 300 - lead; gf < 300; gf++) {
      cmp.record(1, gf, gf === 150 ? 'bad-b' : 'h' + gf, false);
    }
    assert.equal(cmp.counts.compared, 300, `lead=${lead}`);
    assert.equal(cmp.counts.mismatches, 1, `lead=${lead}`);
    assert.equal(cmp.counts.firstMismatch, 150, `lead=${lead}`);
  }
});

test('distribution Float64Array sort preserves input and handles single-element & boundary values', async () => {
  const { distribution } = await import('./metrics.mjs');
  assert.deepEqual(distribution([10]), { steps: 1, p50: 10, p95: 10, p99: 10, worst: 10, overBudget: 0 });
  assert.deepEqual(distribution([20]), { steps: 1, p50: 20, p95: 20, p99: 20, worst: 20, overBudget: 1 });
  const raw = [40, 5, 16.666666666666668, 16.66666666666667, 5, 12];
  const snapshot = raw.slice();
  const d = distribution(raw);
  assert.deepEqual(raw, snapshot, 'distribution must not mutate caller array');
  assert.equal(d.steps, 6);
  assert.equal(d.p50, 12);
  assert.equal(d.worst, 40);
  assert.equal(d.overBudget, 2);
});

test('gridStats static seat keys match seats 2-4 and dynamic fallback for other seat numbers', () => {
  const peers = [2, 3, 4, 5].map((n) => {
    const s = seatState(n);
    s.connected = n !== 3;
    s.live = n === 2 || n === 5;
    s.lastPad = 900;
    s.reader = 100 - n;
    s.rttMs = n * 10;
    s.lead = n;
    s.activeTicks = n * 100;
    s.stale = n;
    s.channel = { queued: n };
    s.compare.record(0, n * 10, 'a', false);
    s.compare.record(1, n * 10, n === 4 ? 'b' : 'a', false);
    return s;
  });
  const g = gridStats(peers, 1000, 110, true);
  assert.equal(g.connectedSeats, 4); // host + seats 2, 4, 5
  assert.equal(g.p2Live, 1);
  assert.equal(g.p3Live, 0);
  assert.equal(g.p3Ticks, undefined);
  assert.equal(g.p4Live, 0);
  assert.equal(g.p4Ticks, 400);
  assert.equal(g.p4FirstMismatch, 40);
  assert.equal(g.p5Live, 1);
  assert.equal(g.p5Ticks, 500);
  assert.equal(g.firstMismatch, 40);
  assert.equal(g.rttMs, 50);
  assert.equal(g.sendKiB, 2 + 4 + 5);
});

test('seeded differential oracle: inputHistory ring buffer and comparisons ring64 match naive references', async () => {
  const { comparisons } = await import('./metrics.mjs');
  const makeRng = (seed) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };

  // Naive reference inputHistory
  const refInputHistory = () => {
    let first = 0;
    let rows = [];
    return {
      get first() { return first; },
      get length() { return first + rows.length; },
      get retained() { return rows.length; },
      push(...batch) { rows.push(...batch); },
      at(frame) { return frame >= first ? rows[frame - first] : undefined; },
      slice(from, end) {
        if (from < first) throw Error('Input cursor behind retained history');
        return rows.slice(from - first, end - first);
      },
      release(consumed, peers) {
        for (const peer of peers ? (Array.isArray(peers) ? peers : peers.values()) : []) {
          if (peer.connected) consumed = Math.min(consumed, peer.reader);
        }
        const drop = consumed - first;
        if (drop < 60) return;
        rows = rows.slice(drop);
        first = consumed;
      },
    };
  };

  for (let seed = 1; seed <= 15; seed++) {
    const rng = makeRng(seed + 1000);
    const ref = refInputHistory();
    const sut = inputHistory();
    const peers = [
      { connected: true, reader: 0 },
      { connected: true, reader: 0 },
      { connected: false, reader: 0 },
    ];
    for (let op = 0; op < 800; op++) {
      const r = rng();
      if (r < 0.55) {
        const n = rng() < 0.75 ? 1 : 1 + Math.floor(rng() * 5);
        const batch = Array.from({ length: n }, (_, k) => [op, k]);
        ref.push(...batch);
        sut.push(...batch);
      } else if (r < 0.8) {
        const from = ref.first + Math.floor(rng() * Math.max(1, ref.retained + 4));
        const end = from + Math.floor(rng() * 110);
        assert.deepEqual(sut.slice(from, end), ref.slice(from, end), `slice seed=${seed} op=${op}`);
        const q = ref.first - 2 + Math.floor(rng() * (ref.retained + 5));
        assert.deepEqual(sut.at(q), ref.at(q), `at seed=${seed} op=${op}`);
      } else {
        for (const p of peers) {
          if (rng() < 0.2) p.connected = !p.connected;
          if (p.connected) p.reader = Math.min(ref.length, Math.max(ref.first, p.reader + Math.floor(rng() * 80)));
        }
        const consumed = ref.first + Math.floor(rng() * (ref.retained + 10));
        ref.release(consumed, peers);
        sut.release(consumed, peers);
      }
      assert.equal(sut.first, ref.first);
      assert.equal(sut.length, ref.length);
      assert.equal(sut.retained, ref.retained);
    }
  }

  // Naive reference comparisons
  const refComparisons = () => {
    const pending = new Map();
    const counts = { compared: 0, mismatches: 0, fullChecks: 0, fullMismatch: 0 };
    return {
      counts,
      record(side, frame, hash, full = false) {
        const key = (full ? 'ram' : 'tick') + frame;
        const other = pending.get(key);
        if (!other) {
          pending.set(key, { side, hash });
          if (pending.size > 2048) pending.delete(pending.keys().next().value);
          return;
        }
        if (other.side === side) return;
        pending.delete(key);
        counts[full ? 'fullChecks' : 'compared']++;
        if (other.hash !== hash) {
          counts[full ? 'fullMismatch' : 'mismatches']++;
          counts.firstMismatch = Math.min(counts.firstMismatch ?? frame, frame);
        }
      },
    };
  };

  for (let seed = 1; seed <= 15; seed++) {
    const rng = makeRng(seed + 2000);
    const ref = refComparisons();
    const sut = comparisons();
    for (let i = 0; i < 3200; i++) {
      const side = rng() < 0.5 ? 0 : 1;
      const full = rng() < 0.1;
      const frame = rng() < 0.05 ? `s-${Math.floor(rng() * 40)}` : Math.floor(rng() * 3500);
      const hash = rng() < 0.9 ? `h-${frame}` : `bad-${i}`;
      ref.record(side, frame, hash, full);
      sut.record(side, frame, hash, full);
    }
    assert.deepEqual(sut.counts, ref.counts, `comparisons seed=${seed}`);
  }
});

test('chunked inputHistory handles multi-chunk growth (>8192 frames), exact 512-boundary release, and multi-chunk slices', () => {
  const hist = inputHistory();
  // Push 10,000 frames (> 16 * 512 = 8192 to exercise chunk-ring growth and shrink).
  for (let i = 0; i < 10000; i++) hist.push([i, i & 7]);
  assert.equal(hist.first, 0);
  assert.equal(hist.length, 10000);
  assert.equal(hist.retained, 10000);

  // Slice crossing chunk boundaries (510..515, 500..1100 spanning 3 chunks).
  assert.deepEqual(
    hist.slice(510, 515).map((r) => r[0]),
    [510, 511, 512, 513, 514],
  );
  const wide = hist.slice(500, 1100);
  assert.equal(wide.length, 600);
  assert.equal(wide[0][0], 500);
  assert.equal(wide[599][0], 1099);

  // Exact 512-frame boundary release.
  hist.release(512);
  assert.equal(hist.first, 512);
  assert.equal(hist.retained, 9488);
  assert.equal(hist.at(511), undefined);
  assert.deepEqual(hist.at(512), [512, 0]);
  assert.deepEqual(hist.slice(512, 514), [[512, 0], [513, 1]]);

  // Drain most of backlog to trigger chunk-ring shrink, then push more to verify wraparound.
  for (let c = 1000; c <= 9800; c += 200) {
    hist.release(c);
    assert.equal(hist.first, c);
    assert.deepEqual(hist.at(c), [c, c & 7]);
  }
  for (let i = 10000; i < 11200; i += 3) hist.push([i, 0], [i + 1, 1], [i + 2, 2]);
  assert.equal(hist.length, 11200);
  assert.deepEqual(hist.at(11199), [11199, 2]);
  assert.deepEqual(hist.slice(10238, 10242).map((r) => r[0]), [10238, 10239, 10240, 10241]);

  // Releasing exactly to retained length empties cleanly without losing absolute frame numbering.
  hist.release(11200);
  assert.equal(hist.first, 11200);
  assert.equal(hist.retained, 0);
  assert.equal(hist.length, 11200);
  hist.push([11200, 9]);
  assert.deepEqual(hist.at(11200), [11200, 9]);
  assert.deepEqual(hist.slice(11200, 11201), [[11200, 9]]);
});

test('deliverFrames isolates channel-mutated rows across rejections, retries, cursor jumps, and acceptance', () => {
  const hist = inputHistory();
  for (let i = 0; i < 250; i++) hist.push([i]);
  let allow = false;
  const received = [];
  const peer = {
    ...seatState(2),
    connected: true,
    channel: {
      queued: 0,
      send(msg) {
        if (!allow) {
          // Hostile/buggy rejecting channel mutates msg.rows in place.
          msg.rows.push([99999]);
          msg.rows[0] = [-1];
          return false;
        }
        // Snapshot before mutating on accept as well.
        received.push({ from: msg.from, head: msg.head, rows: msg.rows.slice() });
        msg.rows.push([88888]);
        return true;
      },
    },
  };

  // Repeated stalled ticks with in-place row mutation must not corrupt retries or advance reader.
  deliverFrames(peer, hist);
  deliverFrames(peer, hist);
  assert.equal(peer.reader, 0);

  // Recovery delivers the exact unmodified 100-frame batches and reader stops at exact history head (250).
  allow = true;
  deliverFrames(peer, hist);
  assert.equal(peer.reader, 250);
  assert.deepEqual(
    received.map((m) => [m.from, m.rows.length, m.rows[0][0], m.rows[m.rows.length - 1][0]]),
    [
      [0, 100, 0, 99],
      [100, 100, 100, 199],
      [200, 50, 200, 249],
    ],
  );

  // If history advances past a stalled peer cursor, deliverFrames still throws behind-history.
  const hist2 = inputHistory();
  for (let i = 0; i < 200; i++) hist2.push([i]);
  const stalled = { ...seatState(3), connected: true, channel: { queued: 0, send: () => false } };
  deliverFrames(stalled, hist2);
  hist2.release(120);
  assert.throws(() => deliverFrames(stalled, hist2), /behind/);

  // Plain array history reflects mutations cleanly.
  const arrHist = Array.from({ length: 100 }, (_, i) => [i]);
  let lastRows = null;
  const plainPeer = {
    ...seatState(4),
    connected: true,
    channel: {
      queued: 0,
      send(msg) {
        lastRows = msg.rows;
        return false;
      },
    },
  };
  deliverFrames(plainPeer, arrHist);
  assert.equal(lastRows[0][0], 0);
  arrHist[0] = [999];
  deliverFrames(plainPeer, arrHist);
  assert.equal(lastRows[0][0], 999);
});

test('distribution handles NaN fallback and large inputs, sanitize ignores inherited keys, comparisons handles mode transitions and >32-bit frames', async () => {
  const { comparisons, distribution, sanitize } = await import('./metrics.mjs');

  // distribution: NaN fallback matches TypedArray sort, large inputs (>128 and >4096) match exact quantiles
  const withNan = [10, NaN, 20, 5, 18];
  const dNan = distribution(withNan);
  assert.equal(dNan.steps, 5);
  assert.equal(dNan.p50, 18);
  assert.equal(Number.isNaN(dNan.worst), true);
  assert.equal(dNan.overBudget, 2);

  const big200 = Array.from({ length: 200 }, (_, i) => ((i * 37) % 200) * 0.25);
  const bigSorted = Float64Array.from(big200).sort();
  const d200 = distribution(big200);
  assert.equal(d200.p50, bigSorted[Math.ceil(200 * 0.5) - 1]);
  assert.equal(d200.p95, bigSorted[Math.ceil(200 * 0.95) - 1]);
  assert.equal(d200.p99, bigSorted[Math.ceil(200 * 0.99) - 1]);
  assert.equal(d200.worst, bigSorted[199]);

  const huge5000 = Array.from({ length: 5000 }, (_, i) => (i * 19) % 100);
  const hugeSorted = Float64Array.from(huge5000).sort();
  const d5000 = distribution(huge5000);
  assert.equal(d5000.p50, hugeSorted[Math.ceil(5000 * 0.5) - 1]);
  assert.equal(d5000.p95, hugeSorted[Math.ceil(5000 * 0.95) - 1]);
  assert.equal(d5000.p99, hugeSorted[Math.ceil(5000 * 0.99) - 1]);
  assert.equal(d5000.worst, hugeSorted[4999]);

  // sanitize: ignores inherited enumerable properties and rounds floats accurately
  const proto = { frame: 999, p50: 12.345 };
  const derived = Object.assign(Object.create(proto), { phase: 'play', steps: 60, p95: 12.345, rttMs: Infinity });
  assert.deepEqual(sanitize(derived), { phase: 'play', steps: 60, p95: 12.35 });

  // comparisons: single-entry collision on promotion (0 & 64), >32-bit safe integer frames, and return to idle mode
  const cmp = comparisons();
  cmp.record(0, 0, 'a', false);
  cmp.record(0, 64, 'b', false); // collides with slot 0 on promotion -> flushes to pending Map
  cmp.record(1, 0, 'a', false);
  cmp.record(1, 64, 'c', false); // empties pending Map -> returns to idle mode 0
  const bigFrame = 0x1_0000_0005;
  cmp.record(0, bigFrame, 'x', false);
  cmp.record(1, bigFrame, 'x', false);
  cmp.record(0, bigFrame + 1, 'r', true);
  cmp.record(1, bigFrame + 1, 'r', true);
  assert.deepEqual(cmp.counts, { compared: 3, mismatches: 1, fullChecks: 1, fullMismatch: 0, firstMismatch: 64 });
});

test('valid() and sanitize() reject malformed objects without throwing; comparisons supports string sides; detached methods work', async () => {
  const { valid } = await import('./seats.mjs');
  const { comparisons } = await import('./metrics.mjs');

  // Bitwise coercion guards: malformed JSON objects with null toString must return false, never throw.
  assert.equal(valid([0, { toString: null }, 0]), false);
  assert.equal(valid([{ toString: null }, 0, 0]), false);
  assert.equal(valid([0, 0, { toString: null }]), false);
  assert.equal(valid([0, 0, 0, { toString: null }, 0]), false);
  assert.equal(valid([0, 0, 0, 0, { toString: null }]), false);
  assert.equal(valid([0, '0', 0]), false);

  // sanitize() must require string phase/failure (reject arrays and { toString: null }).
  assert.equal(sanitize({ phase: ['play'] }), null);
  assert.equal(sanitize({ phase: { toString: null } }), null);
  assert.deepEqual(sanitize({ phase: 'error', failure: ['wasm'] }), { phase: 'error' });
  assert.deepEqual(sanitize({ phase: 'error', failure: { toString: null } }), { phase: 'error' });

  // comparisons() with string side IDs across ring64 promotion and spillover past 64 frames.
  const cmp = comparisons();
  const { record, counts } = cmp; // detached record method must work without receiver
  for (let f = 1; f <= 70; f++) record('host', f, 'h' + f, false);
  // Duplicate same-side records must be ignored (not treated as matching against 'host').
  record('host', 2, 'different', false);
  assert.equal(counts.compared, 0);
  // Matching/mismatching guest side records across both ring and Map spillover.
  for (let f = 1; f <= 70; f++) record('guest', f, f === 10 ? 'BAD' : 'h' + f, false);
  assert.deepEqual(counts, { compared: 70, mismatches: 1, fullChecks: 0, fullMismatch: 0, firstMismatch: 10 });
  // String frame keys work cleanly alongside string sides.
  record('host', 'frame-a', 'x', false);
  record('guest', 'frame-a', 'x', false);
  assert.equal(counts.compared, 71);

  // InputHistory push/at/slice/release work cleanly after valid() hardening and hidden-class retention.
  const hist = inputHistory();
  for (let i = 0; i < 80; i++) hist.push(i);
  assert.equal(hist.at(5), 5);
  assert.deepEqual(hist.slice(10, 14), [10, 11, 12, 13]);
  hist.release(65);
  assert.equal(hist.first, 65);
  assert.equal(hist.at(65), 65);
});
