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

export function sanitize(input) {
  if (!input || !phases.has(input.phase)) return null;
  const sample = { phase: input.phase };
  if (input.phase === 'error' && failures.has(input.failure)) sample.failure = input.failure;
  if (
    input.browser === 'chromium' ||
    input.browser === 'webkit' ||
    input.browser === 'firefox' ||
    input.browser === 'other'
  ) {
    sample.browser = input.browser;
  }
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!fields.has(key)) continue;
    const v = input[key];
    if (Number.isFinite(v) && Math.abs(v) <= 1e9) sample[key] = Math.round(v * 100) / 100;
  }
  return sample;
}
export function distribution(values) {
  /** @type {number} */
  const len = values.length;
  if (len === 0) return { steps: 0, p50: 0, p95: 0, p99: 0, worst: 0, overBudget: 0 };
  if (len === 1) {
    const v = Number(values[0]);
    return { steps: 1, p50: v, p95: v, p99: v, worst: v, overBudget: v > FRAME_BUDGET_MS ? 1 : 0 };
  }
  const a = new Float64Array(len);
  let overBudget = 0;
  for (let i = 0; i < len; i++) {
    const v = values[i];
    a[i] = v;
    if (v > FRAME_BUDGET_MS) overBudget++;
  }
  a.sort();
  return {
    steps: len,
    p50: a[Math.ceil(len * 0.5) - 1],
    p95: a[Math.ceil(len * 0.95) - 1],
    p99: a[Math.ceil(len * 0.99) - 1],
    worst: a[len - 1],
    overBudget,
  };
}
export function comparisons() {
  const pending = new Map();
  // 64-slot direct-mapped fast ring active whenever `pending.size === 0`.
  // Invariant: `slotCount === 0 || pending.size === 0` always holds. On any
  // slot collision, full check, or non-numeric frame while ring entries exist,
  // ring entries flush into `pending` in exact insertion order (`slotSeq`),
  // guaranteeing 100% identical FIFO eviction past 2048 while keeping zero-alloc
  // O(1) hot paths for all normal live netplay leads (0..63 frames).
  let slotFrame = null;
  let slotSide = null;
  let slotHash = null;
  let slotSeq = null;
  let slotCount = 0;
  let seq = 0;
  const counts = { compared: 0, mismatches: 0, fullChecks: 0, fullMismatch: 0 };

  function flushRingToPending() {
    if (slotCount === 0) return;
    const occupied = [];
    for (let i = 0; i < 64; i++) {
      if (slotFrame[i] !== -1) occupied.push(i);
    }
    occupied.sort((a, b) => slotSeq[a] - slotSeq[b]);
    for (let i = 0; i < occupied.length; i++) {
      const idx = occupied[i];
      pending.set(slotFrame[idx] * 2, { side: slotSide[idx], hash: slotHash[idx] });
      slotFrame[idx] = -1;
      slotSide[idx] = undefined;
      slotHash[idx] = undefined;
    }
    slotCount = 0;
  }

  return {
    counts,
    record(side, frame, hash, full = false) {
      if (
        !full &&
        pending.size === 0 &&
        Number.isSafeInteger(frame) &&
        frame >= 0 &&
        frame <= MAX_NUMERIC_COMPARE_FRAME
      ) {
        if (slotFrame === null) {
          slotFrame = new Float64Array(64).fill(-1);
          slotSide = new Array(64);
          slotHash = new Array(64);
          slotSeq = new Float64Array(64);
        }
        const idx = frame & 63;
        const sf = slotFrame[idx];
        if (sf === frame) {
          if (slotSide[idx] === side) return;
          slotFrame[idx] = -1;
          const prevHash = slotHash[idx];
          slotSide[idx] = undefined;
          slotHash[idx] = undefined;
          slotCount--;
          counts.compared++;
          if (prevHash !== hash) {
            counts.mismatches++;
            counts.firstMismatch = Math.min(counts.firstMismatch ?? frame, frame);
          }
          return;
        }
        if (sf === -1) {
          slotFrame[idx] = frame;
          slotSide[idx] = side;
          slotHash[idx] = hash;
          slotSeq[idx] = ++seq;
          slotCount++;
          return;
        }
        // Collision (lead >= 64): preserve exact FIFO order by flushing ring to pending Map.
        flushRingToPending();
      } else if (slotCount > 0) {
        flushRingToPending();
      }

      const key =
        Number.isSafeInteger(frame) && frame >= 0 && frame <= MAX_NUMERIC_COMPARE_FRAME
          ? frame * 2 + (full ? 1 : 0)
          : (full ? 'ram' : 'tick') + frame;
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
}
