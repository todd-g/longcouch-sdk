// Shared with the development server. Never log a client payload wholesale.
const fields = new Set([
  'frame',
  'gameDirect',
  'gameRelay',
  'gameUnknown',
  'callDirect',
  'callRelay',
  'callUnknown',
  'inputFaults',
  'retainedRows',
  'checkedSeats',
  'controlChecked',
  'paceWaits',
  'paceWaitMs',
  'maxLeadFrames',
  'leadBudget',
  'waitingOn',
  'seatLive',
  'audioFaults',
  'callLive',
  'callPeers',
  'connectedSeats',
  ...[2, 3, 4].flatMap((n) =>
    ['Live', 'Ticks', 'Stale', 'RttMs', 'Lead', 'Budget', 'Checks', 'Ram', 'FirstMismatch'].map((k) => 'p' + n + k),
  ),
  'callMuted',
  'callTier',
  'callChanges',
  'callTargetFps',
  'callSendTier',
  'callNetTier',
  'callRateErrors',
  'callOverCap',
  'callBasicCaps',
  'callTxFps',
  'callTxHeight',
  'callTxKbps',
  'callFaults',
  'callVideoFrames',
  'callVideoDrops',
  'callVideoFreezes',
  'callVideoRecoveries',
  'callAudioSamples',
  'callAudioConcealed',
  'clipActive',
  'clipAudio',
  'clipComposite',
  'clipFps',
  'clipBufferMs',
  'clipBufferKiB',
  'clipDropped',
  'clipEndOffsetMs',
  'clipStarts',
  'clipSaved',
  'clipFaults',
  'clipMs',
  'clipBytes',
  'readerFaults',
  'contextLosses',
  'runnerMissing',
  'runnerRetries',
  'runnerMissingAfterRefresh',
  'runnerStaleAfterRefresh',
  'firstFaultFrame',
  'reportDrops',
  'seconds',
  'steps',
  'tickHz',
  'p50',
  'p95',
  'p99',
  'worst',
  'overBudget',
  'gap',
  'hidden',
  'wasmMiB',
  'heapMiB',
  'peakHeapMiB',
  'bootMs',
  'rollbacks',
  'replayFrames',
  'failedRollbacks',
  'stalls',
  'events',
  'audioWorklet',
  'audioGaps',
  'audioGapMs',
  'maxAudioGapMs',
  'audioDropMs',
  'audioDrops',
  'audioJumps',
  'bufferMs',
  'minBufferMs',
  'maxBufferMs',
  'audioSpeedPct',
  'audioTargetMs',
  'rttMs',
  'rtcWarmMs',
  'lead',
  'compared',
  'mismatches',
  'firstMismatch',
  'fullChecks',
  'fullMismatch',
  'catchupMs',
  'catchupFrames',
  'disconnects',
  'backlog',
  'presses',
  'visibilityChanges',
  'digestMs',
  'digestBlockMs',
  'sendKiB',
  'referenceMs',
  'referenceP95',
  'referenceP99',
  'referenceSteps',
  'guestFrames',
  'guestActiveTicks',
  'stalePads',
  'inputAgeMs',
  'handoffs',
]);
const phases = new Set([
  'boot',
  'lobby',
  'loading',
  'control',
  'ready',
  'play',
  'bench',
  'pause',
  'catchup',
  'finished',
  'error',
  'closed',
  'paired',
  'disconnected',
]);
// Never forward arbitrary exception strings, stacks, filenames or signalling data.
const failures = new Set([
  'startup',
  'peer',
  'timeout',
  'history',
  'transport',
  'input',
  'simulation',
  'wasm',
  'runner',
  'integrity',
  'memory-check',
  'display',
  'presentation',
]);
export function faultKind(error, stage) {
  if (stage !== 'simulation') return stage;
  if (error?.name === 'RuntimeError') return 'wasm';
  if (/^frame [0-9]+ did not emulate$/.test(error?.message)) return 'runner';
  if (/^(Rejected remote input|FATAL-RING-STALE|RB-LIVE-MISMATCH|REPLAY-NORUN)/.test(error?.message))
    return 'integrity';
  return stage;
}
const FRAME_BUDGET_MS = 1000 / 60;
const MAX_NUMERIC_COMPARE_FRAME = 0xffffffffffff;

const FIELDS_MAP = Object.create(null);
for (const f of fields) FIELDS_MAP[f] = 1;
const PHASES_MAP = Object.create(null);
for (const p of phases) PHASES_MAP[p] = 1;
const FAILURES_MAP = Object.create(null);
for (const f of failures) FAILURES_MAP[f] = 1;

export function sanitize(input) {
  if (!input || PHASES_MAP[input.phase] !== 1) return null;
  const sample = { phase: input.phase };
  if (input.phase === 'error' && FAILURES_MAP[input.failure] === 1) sample.failure = input.failure;
  const browser = input.browser;
  if (browser === 'chromium' || browser === 'webkit' || browser === 'firefox' || browser === 'other') {
    sample.browser = browser;
  }
  for (const key in input) {
    if (FIELDS_MAP[key] !== 1 || !Object.hasOwn(input, key)) continue;
    const v = input[key];
    if (typeof v === 'number' && v >= -1e9 && v <= 1e9) {
      sample[key] = (v | 0) === v ? v : Math.round(v * 100) / 100;
    }
  }
  return sample;
}

let distScratch = new Float64Array(128);

function quickSelect(a, lo, hi, k) {
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const pivot = a[mid];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const tmp = a[i];
        a[i] = a[j];
        a[j] = tmp;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}

export function distribution(values) {
  /** @type {number} */
  const len = values.length;
  if (len === 0) return { steps: 0, p50: 0, p95: 0, p99: 0, worst: 0, overBudget: 0 };
  if (len === 1) {
    const v = Number(values[0]);
    return { steps: 1, p50: v, p95: v, p99: v, worst: v, overBudget: v > FRAME_BUDGET_MS ? 1 : 0 };
  }
  let a;
  if (len <= 4096) {
    if (len > distScratch.length) {
      let cap = distScratch.length;
      while (cap < len) cap <<= 1;
      distScratch = new Float64Array(cap);
    }
    a = distScratch;
  } else {
    a = new Float64Array(len);
  }
  let overBudget = 0;
  let worst = -Infinity;
  let hasNaN = false;
  for (let i = 0; i < len; i++) {
    const v = Number(values[i]);
    a[i] = v;
    if (v > FRAME_BUDGET_MS) overBudget++;
    if (v > worst) worst = v;
    else if (v !== v) hasNaN = true;
  }
  const i50 = Math.ceil(len * 0.5) - 1;
  const i95 = Math.ceil(len * 0.95) - 1;
  const i99 = Math.ceil(len * 0.99) - 1;
  if (hasNaN) {
    const view = len === a.length ? a : a.subarray(0, len);
    view.sort();
    return {
      steps: len,
      p50: view[i50],
      p95: view[i95],
      p99: view[i99],
      worst: view[len - 1],
      overBudget,
    };
  }
  const p50 = quickSelect(a, 0, len - 1, i50);
  const p95 = i95 === i50 ? p50 : quickSelect(a, i50 + 1, len - 1, i95);
  const p99 = i99 === len - 1 ? worst : i99 === i95 ? p95 : quickSelect(a, i95 + 1, len - 1, i99);
  return {
    steps: len,
    p50,
    p95,
    p99,
    worst,
    overBudget,
  };
}

class Comparisons {
  // Modes:
  // 0 = idle
  // 1 = single pending !full numeric frame (_f, _s, _h)
  // 2 = single pending full numeric frame (_f, _s, _h)
  // 3 = 64-slot direct-mapped ring (_slotCount > 0)
  // 4 = pending Map (_pending.size > 0)
  constructor() {
    this.counts = { compared: 0, mismatches: 0, fullChecks: 0, fullMismatch: 0 };
    this._mode = 0;
    this._f = -1;
    this._s = 0;
    this._h = undefined;
    this._pending = null;
    this._slotFrame = null;
    this._slotSide = null;
    this._slotHash = null;
    this._slotSeq = null;
    this._slotCount = 0;
    this._seq = 0;
  }

  _ensurePending() {
    let map = this._pending;
    if (map === null) {
      map = new Map();
      this._pending = map;
    }
    return map;
  }

  _ensureRing() {
    if (this._slotFrame === null) {
      this._slotFrame = new Array(64).fill(-1);
      this._slotSide = new Int32Array(64);
      this._slotHash = new Array(64);
      this._slotSeq = new Float64Array(64);
    }
  }

  _flushToPending() {
    const map = this._ensurePending();
    const mode = this._mode;
    if (mode === 1) {
      map.set(this._f * 2, { side: this._s, hash: this._h });
      this._h = undefined;
    } else if (mode === 2) {
      map.set(this._f * 2 + 1, { side: this._s, hash: this._h });
      this._h = undefined;
    } else if (mode === 3) {
      const slotFrame = this._slotFrame;
      const slotSide = this._slotSide;
      const slotHash = this._slotHash;
      const slotSeq = this._slotSeq;
      const occupied = [];
      for (let i = 0; i < 64; i++) {
        if (slotFrame[i] !== -1) occupied.push(i);
      }
      occupied.sort((a, b) => slotSeq[a] - slotSeq[b]);
      for (let i = 0; i < occupied.length; i++) {
        const idx = occupied[i];
        map.set(slotFrame[idx] * 2, { side: slotSide[idx], hash: slotHash[idx] });
        slotFrame[idx] = -1;
        slotSide[idx] = 0;
        slotHash[idx] = undefined;
      }
      this._slotCount = 0;
    }
    this._mode = 4;
    return map;
  }

  record(side, frame, hash, full = false) {
    const mode = this._mode;
    if (!full) {
      if (mode === 0) {
        if ((frame >>> 0) === frame) {
          this._mode = 1;
          this._f = frame;
          this._s = side;
          this._h = hash;
          return;
        }
      } else if (mode === 1 && this._f === frame) {
        if (this._s === side) return;
        this._mode = 0;
        const prevHash = this._h;
        this._h = undefined;
        const counts = this.counts;
        counts.compared++;
        if (prevHash !== hash) {
          counts.mismatches++;
          if (counts.firstMismatch === undefined || frame < counts.firstMismatch) {
            counts.firstMismatch = frame;
          }
        }
        return;
      }
    }
    this._recordSlow(side, frame, hash, full);
  }

  _recordSlow(side, frame, hash, full) {
    const isNum =
      (frame >>> 0) === frame ||
      (Number.isSafeInteger(frame) && frame >= 0 && frame <= MAX_NUMERIC_COMPARE_FRAME);
    const mode = this._mode;
    if (isNum && mode !== 4) {
      if (!full) {
        if (mode === 0) {
          this._mode = 1;
          this._f = frame;
          this._s = side;
          this._h = hash;
          return;
        }
        if (mode === 1) {
          const prevIdx = this._f & 63;
          const idx = frame & 63;
          if (prevIdx !== idx) {
            this._ensureRing();
            const sf = this._slotFrame;
            const ss = this._slotSide;
            const sh = this._slotHash;
            const sq = this._slotSeq;
            sf[prevIdx] = this._f;
            ss[prevIdx] = this._s;
            sh[prevIdx] = this._h;
            sq[prevIdx] = ++this._seq;
            sf[idx] = frame;
            ss[idx] = side;
            sh[idx] = hash;
            sq[idx] = ++this._seq;
            this._h = undefined;
            this._slotCount = 2;
            this._mode = 3;
            return;
          }
        } else if (mode === 3) {
          const idx = frame & 63;
          const slotFrame = this._slotFrame;
          const sf = slotFrame[idx];
          if (sf === frame) {
            if (this._slotSide[idx] === side) return;
            slotFrame[idx] = -1;
            const prevHash = this._slotHash[idx];
            this._slotSide[idx] = 0;
            this._slotHash[idx] = undefined;
            if (--this._slotCount === 0) this._mode = 0;
            const counts = this.counts;
            counts.compared++;
            if (prevHash !== hash) {
              counts.mismatches++;
              if (counts.firstMismatch === undefined || frame < counts.firstMismatch) {
                counts.firstMismatch = frame;
              }
            }
            return;
          }
          if (sf === -1) {
            slotFrame[idx] = frame;
            this._slotSide[idx] = side;
            this._slotHash[idx] = hash;
            this._slotSeq[idx] = ++this._seq;
            this._slotCount++;
            return;
          }
        }
      } else {
        if (mode === 0) {
          this._mode = 2;
          this._f = frame;
          this._s = side;
          this._h = hash;
          return;
        }
        if (mode === 2 && this._f === frame) {
          if (this._s === side) return;
          this._mode = 0;
          const prevHash = this._h;
          this._h = undefined;
          const counts = this.counts;
          counts.fullChecks++;
          if (prevHash !== hash) {
            counts.fullMismatch++;
            if (counts.firstMismatch === undefined || frame < counts.firstMismatch) {
              counts.firstMismatch = frame;
            }
          }
          return;
        }
      }
    }

    const map = mode === 4 ? this._pending : this._flushToPending();
    const key = isNum ? frame * 2 + (full ? 1 : 0) : (full ? 'ram' : 'tick') + frame;
    const other = map.get(key);
    if (!other) {
      map.set(key, { side, hash });
      if (map.size > 2048) map.delete(map.keys().next().value);
      return;
    }
    if (other.side === side) return;
    map.delete(key);
    if (map.size === 0) this._mode = 0;
    const counts = this.counts;
    if (full) {
      counts.fullChecks++;
      if (other.hash !== hash) {
        counts.fullMismatch++;
        counts.firstMismatch = Math.min(counts.firstMismatch ?? frame, frame);
      }
    } else {
      counts.compared++;
      if (other.hash !== hash) {
        counts.mismatches++;
        counts.firstMismatch = Math.min(counts.firstMismatch ?? frame, frame);
      }
    }
  }
}

// Keep one inert instance alive so V8 retains Comparisons' hidden class across major GCs.
const _comparisonsAnchor = new Comparisons();

export function comparisons() {
  if (_comparisonsAnchor._mode < 0) return _comparisonsAnchor;
  return new Comparisons();
}
