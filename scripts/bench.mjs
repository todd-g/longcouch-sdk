// Repeatable synthetic benchmark & interleaved A/B comparator for @longcouch/sdk.
// Runs in a single Node process with original synthetic fixtures only — zero real
// media, devices, network, rooms, or private data.
//
// Usage:
//   node --expose-gc scripts/bench.mjs [distDir] [--only=name1,name2] [--json]
//   node scripts/bench.mjs --compare <baselineDist> <candidateDist> [--pairs=5] [--only=name1,name2]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { performance, PerformanceObserver } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, join } from "node:path";
import v8 from "node:v8";

export const SCENARIO_NAMES = Object.freeze([
  "netplay.inputHistory.steady",
  "netplay.inputHistory.catchup",
  "netplay.gridAndMetrics.60hz",
  "events.confirmed.longMatch",
  "events.confirmed.rollbackStorm",
  "bots.pipeline.4seat60hz",
  "bots.replay.4seat",
  "bots.validateObservation.nested",
  "plugins.moments.8plugins",
  "media.adaptivePolicy.4seat",
  "e2e.match4seat60hz",
  "calls.groupCall.sample",
  "bots.tape.parseSerialize",
  "plugins.pictures.pixelHash",
  "bots.recorder.4seatHeavy",
  "bots.workerEndpoint.roundtrip",
  "plugins.pictures.surfacesAndAsks",
  "calls.lifecycle.churn",
  "haptics.rumbleAndPresets.60hz",
  "plugins.achievements.matchAndResults",
  "plugins.catalogAndModPacks.resolve",
]);

export function parseOnlyFilter(onlyArg, knownNames = SCENARIO_NAMES) {
  if (onlyArg === undefined || onlyArg === null) return [...knownNames];
  if (typeof onlyArg !== "string" || !onlyArg.startsWith("--only=")) {
    throw new Error(`Invalid --only argument: ${String(onlyArg)}`);
  }
  const raw = onlyArg.slice("--only=".length);
  if (raw.length === 0) {
    throw new Error("--only= must list at least one scenario name");
  }
  const parts = raw.split(",");
  const known = new Set(knownNames);
  const selected = new Set();
  const unknown = [];
  for (const part of parts) {
    if (part.length === 0 || part.trim() !== part) {
      throw new Error(`Invalid empty or whitespace scenario name in ${onlyArg}`);
    }
    if (!known.has(part)) unknown.push(part);
    else selected.add(part);
  }
  if (unknown.length > 0) {
    throw new Error(`Unknown scenario(s) in --only: ${unknown.join(", ")} (known: ${knownNames.join(", ")})`);
  }
  if (selected.size === 0) {
    throw new Error("--only selected zero scenarios");
  }
  return knownNames.filter((n) => selected.has(n));
}

export function parsePairsArg(pairsArg) {
  if (pairsArg === undefined || pairsArg === null) return 5;
  if (typeof pairsArg !== "string" || !pairsArg.startsWith("--pairs=")) {
    throw new Error(`Invalid --pairs argument: ${String(pairsArg)}`);
  }
  const raw = pairsArg.slice("--pairs=".length);
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Invalid --pairs value "${raw}": must be a positive integer >= 1`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`Invalid --pairs value "${raw}": must be a safe positive integer`);
  }
  return n;
}

export function validateCompareArgs(argv, knownNames = SCENARIO_NAMES) {
  const baseRaw = argv[3];
  const candRaw = argv[4];
  if (!baseRaw || baseRaw.startsWith("--") || !candRaw || candRaw.startsWith("--")) {
    throw new Error("Usage: node scripts/bench.mjs --compare <baselineDist> <candidateDist> [--pairs=N] [--only=a,b]");
  }
  let pairsArg = null;
  let onlyArg = null;
  for (const arg of argv.slice(5)) {
    if (arg.startsWith("--pairs=")) {
      if (pairsArg !== null) throw new Error("Duplicate --pairs argument");
      pairsArg = arg;
    } else if (arg.startsWith("--only=")) {
      if (onlyArg !== null) throw new Error("Duplicate --only argument");
      onlyArg = arg;
    } else {
      throw new Error(`Unknown --compare option: ${arg}`);
    }
  }
  return {
    baseDir: resolve(baseRaw),
    candDir: resolve(candRaw),
    pairs: parsePairsArg(pairsArg),
    onlyArg,
    requestedNames: parseOnlyFilter(onlyArg, knownNames),
  };
}

export function validateSingleArgs(argv, knownNames = SCENARIO_NAMES) {
  const distArg = argv[2];
  if (distArg !== undefined && distArg.startsWith("--")) {
    throw new Error(`Expected distDir as first argument (or --compare), got flag: ${distArg}`);
  }
  let jsonMode = false;
  let onlyArg = null;
  for (const arg of argv.slice(3)) {
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg.startsWith("--only=")) {
      if (onlyArg !== null) throw new Error("Duplicate --only argument");
      onlyArg = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return {
    distDir: resolve(distArg ?? "./dist"),
    jsonMode,
    onlyArg,
    requestedNames: parseOnlyFilter(onlyArg, knownNames),
  };
}

export function sumGcInWindow(entries, t0, t1) {
  let count = 0;
  let ms = 0;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.startTime >= t0 && e.startTime <= t1) {
      count++;
      ms += e.duration;
    }
  }
  return { gcCount: count, gcMs: +ms.toFixed(3) };
}

function fnvInit() {
  return 2166136261 >>> 0;
}
function fnvInt(h, n) {
  h = Math.imul(h ^ (n & 0xff), 16777619) >>> 0;
  h = Math.imul(h ^ ((n >>> 8) & 0xff), 16777619) >>> 0;
  h = Math.imul(h ^ ((n >>> 16) & 0xff), 16777619) >>> 0;
  h = Math.imul(h ^ ((n >>> 24) & 0xff), 16777619) >>> 0;
  return h;
}
function fnvStr(h, s) {
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  }
  return h;
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function compareRunBatches(baseRuns, candRuns, requestedNames = null) {
  if (!Array.isArray(baseRuns) || !Array.isArray(candRuns) || baseRuns.length === 0 || baseRuns.length !== candRuns.length) {
    throw new Error(`Invalid run batches: base=${baseRuns?.length ?? 0}, cand=${candRuns?.length ?? 0}`);
  }
  const pairs = baseRuns.length;
  const firstBase = baseRuns[0];
  if (!firstBase || typeof firstBase !== "object" || Array.isArray(firstBase)) {
    throw new Error("Baseline run 0 results must be an object");
  }
  const names = requestedNames ? [...requestedNames] : Object.keys(firstBase);
  if (names.length === 0) {
    throw new Error("Comparison matched zero scenarios");
  }
  const expectedSet = new Set(names);

  const validateRun = (run, label) => {
    if (!run || typeof run !== "object" || Array.isArray(run)) {
      throw new Error(`${label} results must be an object`);
    }
    const keys = Object.keys(run);
    for (const k of names) {
      if (!Object.hasOwn(run, k)) {
        throw new Error(`${label} is missing required scenario "${k}"`);
      }
      const r = run[k];
      if (!r || typeof r !== "object") {
        throw new Error(`${label} scenario "${k}" result must be an object`);
      }
      if (typeof r.ms !== "number" || !Number.isFinite(r.ms) || r.ms < 0) {
        throw new Error(`${label} scenario "${k}" has invalid ms: ${String(r.ms)}`);
      }
      if (typeof r.hash !== "string" || r.hash.length === 0) {
        throw new Error(`${label} scenario "${k}" is missing a non-empty checksum hash`);
      }
      if (typeof r.gcCount !== "number" || !Number.isFinite(r.gcCount) || r.gcCount < 0) {
        throw new Error(`${label} scenario "${k}" has invalid gcCount: ${String(r.gcCount)}`);
      }
      if (typeof r.gcMs !== "number" || !Number.isFinite(r.gcMs) || r.gcMs < 0) {
        throw new Error(`${label} scenario "${k}" has invalid gcMs: ${String(r.gcMs)}`);
      }
      if (r.cpuMs !== undefined && (typeof r.cpuMs !== "number" || !Number.isFinite(r.cpuMs) || r.cpuMs < 0)) {
        throw new Error(`${label} scenario "${k}" has invalid cpuMs: ${String(r.cpuMs)}`);
      }
    }
    for (const k of keys) {
      if (!expectedSet.has(k)) {
        throw new Error(`${label} contains unexpected extra scenario "${k}"`);
      }
    }
  };

  for (let i = 0; i < pairs; i++) {
    validateRun(baseRuns[i], `baseRuns[${i}]`);
    validateRun(candRuns[i], `candRuns[${i}]`);
  }

  let mismatch = false;
  const rows = [];
  for (const name of names) {
    const bMs = baseRuns.map((r) => r[name].ms);
    const cMs = candRuns.map((r) => r[name].ms);
    const bMed = median(bMs);
    const cMed = median(cMs);
    const pct = bMed === 0 ? 0 : ((cMed - bMed) / bMed) * 100;
    const p95Key = ["tickUs", "pollUs", "rollbackCycleUs", "frameUs", "msgUs", "sampleUs"].find(
      (k) => firstBase[name][k],
    );
    let bP95 = null;
    let cP95 = null;
    if (p95Key) {
      const bVals = baseRuns.map((r) => r[name][p95Key]?.p95);
      const cVals = candRuns.map((r) => r[name][p95Key]?.p95);
      if (!bVals.every((v) => typeof v === "number" && Number.isFinite(v)) || !cVals.every((v) => typeof v === "number" && Number.isFinite(v))) {
        throw new Error(`Scenario "${name}" has missing or non-finite ${p95Key}.p95 across runs`);
      }
      bP95 = median(bVals);
      cP95 = median(cVals);
    }
    const p95Pct = bP95 && cP95 ? ((cP95 - bP95) / bP95) * 100 : null;
    const bGc = median(baseRuns.map((r) => r[name].gcCount));
    const cGc = median(candRuns.map((r) => r[name].gcCount));
    const bGcMs = median(baseRuns.map((r) => r[name].gcMs));
    const cGcMs = median(candRuns.map((r) => r[name].gcMs));
    const baseHasCpu = baseRuns.map((r) => r[name].cpuMs !== undefined);
    const candHasCpu = candRuns.map((r) => r[name].cpuMs !== undefined);
    const anyCpu = baseHasCpu.some(Boolean) || candHasCpu.some(Boolean);
    const allCpu = baseHasCpu.every(Boolean) && candHasCpu.every(Boolean);
    if (anyCpu && !allCpu) {
      throw new Error(`Scenario "${name}" has inconsistently populated cpuMs across runs`);
    }
    const bCpu = allCpu ? median(baseRuns.map((r) => r[name].cpuMs)) : null;
    const cCpu = allCpu ? median(candRuns.map((r) => r[name].cpuMs)) : null;
    const cpuPct = bCpu !== null && cCpu !== null && bCpu > 0 ? ((cCpu - bCpu) / bCpu) * 100 : null;
    const baseHash = firstBase[name].hash;
    const allMatch =
      baseRuns.every((r) => r[name].hash === baseHash) && candRuns.every((r) => r[name].hash === baseHash);
    if (!allMatch) mismatch = true;
    let wins = 0;
    for (let i = 0; i < pairs; i++) if (cMs[i] < bMs[i]) wins++;
    rows.push({
      name,
      bMed,
      cMed,
      pct,
      bCpu,
      cCpu,
      cpuPct,
      bP95,
      cP95,
      p95Pct,
      bGc,
      cGc,
      bGcMs,
      cGcMs,
      allMatch,
      wins,
      pairs,
    });
  }
  return { ok: !mismatch, rows };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain && process.argv[2] === "--compare") {
  let cfg;
  try {
    cfg = validateCompareArgs(process.argv);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const selfPath = fileURLToPath(import.meta.url);
  const { baseDir, candDir, pairs, onlyArg, requestedNames } = cfg;

  const runOne = (dir) => {
    const cmdArgs = ["--expose-gc", selfPath, dir, "--json"];
    if (onlyArg) cmdArgs.push(onlyArg);
    const out = execFileSync(process.execPath, cmdArgs, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return JSON.parse(out).results;
  };

  const baseRuns = [];
  const candRuns = [];
  for (let i = 0; i < pairs; i++) {
    if (i % 2 === 0) {
      baseRuns.push(runOne(baseDir));
      candRuns.push(runOne(candDir));
    } else {
      candRuns.push(runOne(candDir));
      baseRuns.push(runOne(baseDir));
    }
  }

  let compared;
  try {
    compared = compareRunBatches(baseRuns, candRuns, requestedNames);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }

  console.log(`Interleaved A/B Comparison (${pairs} pairs = ${pairs * 2} isolated runs)`);
  console.log(`  Baseline:  ${baseDir}`);
  console.log(`  Candidate: ${candDir}\n`);
  console.log(
    `${"Scenario".padEnd(34)} ${"Base ms".padStart(8)} ${"Cand ms".padStart(8)} ${"Delta".padStart(8)} ${"Base CPU".padStart(9)} ${"Cand CPU".padStart(9)} ${"CPU Δ".padStart(8)} ${"Base p95".padStart(9)} ${"Cand p95".padStart(9)} ${"p95 Δ".padStart(8)} ${"GC cnt".padStart(9)} ${"GC ms".padStart(12)} ${"Chk".padStart(5)} ${"Wins".padStart(5)}`,
  );
  console.log("-".repeat(156));

  for (const r of compared.rows) {
    const deltaStr = `${r.pct >= 0 ? "+" : ""}${r.pct.toFixed(1)}%`;
    const cpuDeltaStr = r.cpuPct !== null ? `${r.cpuPct >= 0 ? "+" : ""}${r.cpuPct.toFixed(1)}%` : "-";
    const p95DeltaStr = r.p95Pct !== null ? `${r.p95Pct >= 0 ? "+" : ""}${r.p95Pct.toFixed(1)}%` : "-";
    console.log(
      `${r.name.padEnd(34)} ${r.bMed.toFixed(2).padStart(8)} ${r.cMed.toFixed(2).padStart(8)} ${deltaStr.padStart(8)} ${(r.bCpu !== null ? r.bCpu.toFixed(2) : "-").padStart(9)} ${(r.cCpu !== null ? r.cCpu.toFixed(2) : "-").padStart(9)} ${cpuDeltaStr.padStart(8)} ${(r.bP95 !== null ? r.bP95.toFixed(2) + "µ" : "-").padStart(9)} ${(r.cP95 !== null ? r.cP95.toFixed(2) + "µ" : "-").padStart(9)} ${p95DeltaStr.padStart(8)} ${(r.bGc + "→" + r.cGc).padStart(9)} ${(r.bGcMs.toFixed(1) + "→" + r.cGcMs.toFixed(1)).padStart(12)} ${(r.allMatch ? "OK" : "DIFF").padStart(5)} ${(r.wins + "/" + r.pairs).padStart(5)}`,
    );
  }
  if (!compared.ok) {
    console.error("\nERROR: Semantic checksum mismatch detected between baseline and candidate!");
    process.exit(1);
  }
  process.exit(0);
}

async function runSingleBench() {
  let cfg;
  try {
    cfg = validateSingleArgs(process.argv);
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const { distDir, jsonMode, requestedNames } = cfg;

  const imp = (rel) => import(pathToFileURL(join(distDir, rel)).href);

  const [
    seatsMod,
    lobbyMod,
    metricsMod,
    routesMod,
    cameraMod,
    guestClockMod,
    callsMod,
    eventsMod,
    pluginsMod,
    picturesMod,
    botsMod,
    recorderCoreMod,
    padMod,
    hapticsMod,
    momentHapticsMod,
    achievementsMod,
    modPacksMod,
    catalogMod,
  ] = await Promise.all([
    imp('play/seats.mjs'),
    imp('play/lobby.mjs'),
    imp('play/metrics.mjs'),
    imp('play/routes.mjs'),
    imp('play/camera.mjs'),
    imp('play/guest-clock.mjs'),
    imp('calls.mjs'),
    imp('events.mjs'),
    imp('plugins.mjs'),
    imp('extensions/pictures.mjs'),
    imp('bots/index.mjs'),
    imp('bots/recorder-core.mjs'),
    imp('pad.js'),
    imp('play/haptics.mjs'),
    imp('extensions/moment-haptics.mjs'),
    imp('extensions/achievements.mjs'),
    imp('extensions/mod-packs.mjs'),
    imp('extensions/catalog.mjs'),
  ]);

  const { ZERO_INPUT } = padMod;

  const gcEntries = [];
  const gcObs = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      gcEntries.push({ startTime: entry.startTime, duration: entry.duration });
    }
  });
  gcObs.observe({ entryTypes: ['gc'] });

function percentiles(samples) {
  if (!samples.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const a = Float64Array.from(samples).sort();
  const at = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil(a.length * p) - 1))];
  return {
    p50: +at(0.5).toFixed(3),
    p95: +at(0.95).toFixed(3),
    p99: +at(0.99).toFixed(3),
    max: +at(1).toFixed(3),
  };
}

function makeFakeStatsReport(sec, rttSec, bwLimited, framesEncoded, bytesSent, framesDecoded, framesDropped, extraRows = 60) {
  const m = new Map();
  m.set('transport-0', { type: 'transport', id: 'transport-0', selectedCandidatePairId: 'pair-active' });
  for (let i = 0; i < 6; i++) {
    m.set(`local-${i}`, { type: 'local-candidate', id: `local-${i}`, candidateType: i === 0 ? 'host' : 'srflx' });
    m.set(`remote-${i}`, { type: 'remote-candidate', id: `remote-${i}`, candidateType: i === 0 ? 'srflx' : 'relay' });
    m.set(`pair-${i}`, {
      type: 'candidate-pair',
      id: `pair-${i}`,
      localCandidateId: `local-${i}`,
      remoteCandidateId: `remote-${i}`,
      state: 'succeeded',
      nominated: false,
      selected: false,
      currentRoundTripTime: 0.05,
    });
  }
  m.set('pair-active', {
    type: 'candidate-pair',
    id: 'pair-active',
    localCandidateId: 'local-0',
    remoteCandidateId: 'remote-0',
    state: 'succeeded',
    nominated: true,
    selected: true,
    currentRoundTripTime: rttSec,
  });
  m.set('out-video', {
    type: 'outbound-rtp',
    kind: 'video',
    timestamp: sec * 1000,
    framesEncoded,
    bytesSent,
    frameHeight: 180,
    qualityLimitationReason: bwLimited ? 'bandwidth' : 'none',
  });
  m.set('out-audio', {
    type: 'outbound-rtp',
    kind: 'audio',
    timestamp: sec * 1000,
    bytesSent: sec * 4000,
  });
  m.set('in-video', {
    type: 'inbound-rtp',
    kind: 'video',
    timestamp: sec * 1000,
    framesDecoded,
    framesDropped,
    freezeCount: Math.floor(framesDropped / 10),
  });
  m.set('in-audio', {
    type: 'inbound-rtp',
    kind: 'audio',
    timestamp: sec * 1000,
    totalSamplesReceived: sec * 48000,
    concealedSamples: sec * 12,
  });
  for (let i = 0; i < extraRows; i++) {
    m.set(`codec-${i}`, { type: i % 2 === 0 ? 'codec' : 'media-source', id: `codec-${i}`, timestamp: sec * 1000 });
  }
  return m;
}

const scenarios = {
  // 1. Steady-state 10-minute 60Hz inputHistory
  'netplay.inputHistory.steady'(scale = 1) {
    const host = seatsMod.inputHistory();
    const guest = seatsMod.inputHistory();
    const peers = [4, 2, 3].map((n) => ({
      ...seatsMod.seatState(n),
      connected: n !== 4,
      channel: { queued: 0, send: () => true },
    }));
    const [, , slow] = peers;
    let h = fnvInit();
    let guestSent = 0;
    slow.channel.send = ({ from, rows }) => {
      if (guestSent % 8 !== 7) {
        guestSent++;
        return false;
      }
      guestSent++;
      if (from !== guest.length) throw new Error('cursor mismatch');
      guest.push(...rows);
      return true;
    };
    const frames = Math.round(36000 * scale);
    for (let f = 0; f < frames; f++) {
      host.push([f, f & 0xff, (f * 3) & 63]);
      for (let i = 0; i < peers.length; i++) seatsMod.deliverFrames(peers[i], host);
      host.release(f + 1, peers);
      if (f >= 16 && guest.length > f - 16) {
        const row = guest.at(f - 16);
        if (row) h = fnvInt(h, row[0]);
        guest.release(f - 15);
      }
    }
    h = fnvInt(h, host.retained);
    h = fnvInt(h, guest.length);
    return { hash: h.toString(16), extra: { hostRetained: host.retained, guestLen: guest.length } };
  },

  // 2. Connected stalled-sender backpressure catch-up (30,000-frame backlog drain; does not model disconnected checkpoint rejoin)
  'netplay.inputHistory.catchup'(scale = 1) {
    const host = seatsMod.inputHistory();
    const fastPeer = { ...seatsMod.seatState(2), connected: true, channel: { queued: 0, send: () => true } };
    const slowPeer = { ...seatsMod.seatState(3), connected: true, channel: { queued: 0, send: () => false } };
    const peers = [fastPeer, slowPeer];
    let h = fnvInit();
    const backlog = Math.round(30000 * scale);
    // Phase 1: slowPeer stalled while host runs
    for (let f = 0; f < backlog; f++) {
      host.push([f, f & 15, (f % 80) - 40]);
      seatsMod.deliverFrames(fastPeer, host);
      seatsMod.deliverFrames(slowPeer, host);
      host.release(f + 1, peers);
    }
    // Phase 2: slowPeer drains 100 frames per tick while host keeps pushing
    const drainTicks = Math.ceil(backlog / 100) + 10;
    const tickUs = [];
    for (let f = backlog; f < backlog + drainTicks; f++) {
      const t0 = performance.now();
      host.push([f, f & 15, (f % 80) - 40]);
      seatsMod.deliverFrames(fastPeer, host);
      let allowed = 1;
      slowPeer.channel.send = ({ from, rows }) => {
        if (allowed <= 0) return false;
        allowed--;
        h = fnvInt(h, from);
        h = fnvInt(h, rows[0][0]);
        return true;
      };
      seatsMod.deliverFrames(slowPeer, host);
      host.release(f + 1, peers);
      tickUs.push((performance.now() - t0) * 1000);
    }
    h = fnvInt(h, host.retained);
    h = fnvInt(h, slowPeer.reader);
    return {
      hash: h.toString(16),
      tickUs: percentiles(tickUs),
      extra: { retainedEnd: host.retained, slowReader: slowPeer.reader },
    };
  },

  // 3. 4-seat 60Hz grid input processing, pacing, comparisons, stats & sanitize
  'netplay.gridAndMetrics.60hz'(scale = 1) {
    const peers = [4, 2, 3].map((n) => ({
      ...seatsMod.seatState(n),
      connected: true,
      live: true,
      lastPad: 0,
      pad: { buttons: 1, lx: n * 10, ly: -5, cx: 0, cy: 0 },
      channel: { queued: 2 },
      rttMs: 18 + n * 5,
      lead: 2,
    }));
    const local = { buttons: 1, lx: 12, ly: -4, cx: 0, cy: 0 };
    let h = fnvInit();
    const tickDurations = new Array(60);
    const frames = Math.round(18000 * scale);
    for (let f = 1; f <= frames; f++) {
      const now = f * 16.6667;
      for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        const raw = seatsMod.pack({
          buttons: (f + i) & 3,
          lx: ((f + i * 7) % 160) - 80,
          ly: ((f * 3 + i) % 160) - 80,
          cx: f % 10 === 0 ? 40 : 0,
          cy: 0,
        });
        if (seatsMod.valid(raw)) {
          p.pad = seatsMod.unpack(raw);
          p.lastPad = now;
          if (f % 17 === 0) p.latchedButtons |= 4;
        }
        p.ackFrame = f - (i === 1 ? 4 : 2);
        const hash = (f * 2654435761) >>> 0;
        p.compare.record(0, f, hash, false);
        p.compare.record(1, f, hash, false);
        if (f % 600 === 0) {
          p.compare.record(0, f, hash ^ 0x55aa, true);
          p.compare.record(1, f, hash ^ 0x55aa, true);
        }
      }
      const grid = seatsMod.readGrid(local, peers, f, now, true);
      h = fnvInt(h, grid[0].buttons + grid[1].lx + grid[2].ly + grid[3].cx);
      const blocker = lobbyMod.blockingSeat(peers, f, true);
      if (blocker) h = fnvInt(h, blocker);
      tickDurations[(f - 1) % 60] = 4.5 + ((f * 13) % 15);
      if (f % 60 === 0) {
        for (const p of peers) {
          lobbyMod.observePeerRtt(p, 20 + ((f / 60) % 5 === 0 ? 90 : 5));
          if (f % 180 === 0) lobbyMod.observePeerWait(p, 35, now);
          lobbyMod.relaxPeerPace(p, f, now, true);
        }
        const dist = metricsMod.distribution(tickDurations);
        const gs = seatsMod.gridStats(peers, now, f, true);
        const san = metricsMod.sanitize({ phase: 'play', browser: 'chromium', frame: f, ...dist, ...gs });
        h = fnvInt(h, san.compared + san.overBudget + san.connectedSeats);
      }
    }
    return { hash: h.toString(16) };
  },

  // 4. Confirmed event reader over a 10-minute match with 220 regular + 100 passing moments
  'events.confirmed.longMatch'(scale = 1) {
    let h = fnvInit();
    let published = 0;
    const passing = new Set(['respawn']);
    const reader = {
      game: 'arena',
      signature: [
        [0x80000000, 0x12345678],
        [0x80000004, 0x9abcdef0],
      ],
      passing,
      observe(mem) {
        const phaseWord = mem.u32(0x80000100);
        if (phaseWord === 0) return { phase: 'idle' };
        if (phaseWord === 1) return { phase: 'play' };
        return {
          phase: 'final',
          result: {
            game: 'arena',
            mode: 'vs',
            verified: true,
            players: [
              { port: 0, place: 1, team: null, stats: { score: mem.u32(0x80000110) } },
              { port: 1, place: 2, team: null, stats: { score: mem.u32(0x80000114) } },
            ],
            winners: [0],
            summary: 'ok',
          },
        };
      },
      watch(mem, seen, emit) {
        const kills = mem.u32(0x80000110);
        const prevKills = seen.get('kills') ?? 0;
        if (kills > prevKills) {
          seen.set('kills', kills);
          emit({ kind: 'kill', by: kills & 3, on: (kills + 1) & 3, n: kills });
        }
        const respawns = mem.u32(0x80000118);
        const prevRespawns = seen.get('respawns') ?? 0;
        if (respawns > prevRespawns) {
          seen.set('respawns', respawns);
          emit({ kind: 'respawn', by: respawns & 3, on: null, n: null });
        }
        seen.set('views', 4);
      },
      keep(mem, seen) {
        seen.set('now:leader', mem.u32(0x80000110) & 3);
      },
      views: (seen) => seen.get('views') ?? null,
      now: (seen, port) => {
        const l = seen.get('now:leader');
        return l === undefined || port === null ? null : { kind: 'race', place: l === port ? 1 : 2, of: 4 };
      },
    };

    const journal = eventsMod.confirmedReader(reader, (ev) => {
      published++;
      h = fnvInt(h, ev.seq);
      h = fnvInt(h, ev.frame);
      h = fnvStr(h, ev.event.kind);
      if (ev.views) h = fnvInt(h, ev.views);
    });

    let phaseWord = 1;
    let kills = 0;
    let respawns = 0;
    const read32 = (addr) => {
      if (addr === 0x80000000) return 0x12345678;
      if (addr === 0x80000004) return 0x9abcdef0;
      if (addr === 0x80000100) return phaseWord;
      if (addr === 0x80000110) return kills;
      if (addr === 0x80000114) return kills >> 1;
      if (addr === 0x80000118) return respawns;
      return 0;
    };

    const earlyPollUs = [];
    const latePollUs = [];
    const allPollUs = [];
    const totalFrames = Math.round(36000 * scale);
    const finalStart = totalFrames - 200;

    for (let f = 1; f <= totalFrames; f++) {
      if (f <= Math.min(22000, finalStart) && f % 100 === 0) kills++;
      if (f <= Math.min(30000, finalStart) && f % 300 === 0) respawns++;
      if (f > finalStart) phaseWord = 2;
      if (f % 8 === 0) {
        const t0 = performance.now();
        journal.step(f, read32);
        journal.confirm(f);
        const us = (performance.now() - t0) * 1000;
        allPollUs.push(us);
        if (f <= totalFrames * 0.12) earlyPollUs.push(us);
        else if (f >= totalFrames * 0.78) latePollUs.push(us);
      } else {
        journal.step(f, read32);
      }
      if (f % 600 === 0) {
        const n = journal.now(0);
        if (n) h = fnvInt(h, n.place);
      }
    }
    const st = journal.status();
    h = fnvInt(h, published);
    h = fnvInt(h, st.through);
    return {
      hash: h.toString(16),
      pollUs: percentiles(allPollUs),
      earlyPollUs: percentiles(earlyPollUs),
      latePollUs: percentiles(latePollUs),
      extra: { published, through: st.through },
    };
  },

  // 5. Confirmed reader rollback storms with deep timeline already accumulated
  'events.confirmed.rollbackStorm'(scale = 1) {
    let h = fnvInit();
    let published = 0;
    const reader = {
      game: 'race',
      signature: [[0x80000000, 0x11223344]],
      observe: () => ({ phase: 'play' }),
      watch(mem, seen, emit) {
        const k = mem.u32(0x80000010);
        const prev = seen.get('k') ?? 0;
        if (k !== prev) {
          seen.set('k', k);
          emit({ kind: 'lead', by: k & 3, on: prev & 3, n: k });
        }
      },
    };
    const journal = eventsMod.confirmedReader(reader, (ev) => {
      published++;
      h = fnvInt(h, ev.seq);
      h = fnvInt(h, ev.frame);
      if ('by' in ev.event && ev.event.by !== null) h = fnvInt(h, ev.event.by);
    });
    let val = 0;
    const read32 = (addr) => (addr === 0x80000000 ? 0x11223344 : addr === 0x80000010 ? val : 0);

    const preload = Math.round(180 * scale);
    for (let i = 1; i <= preload; i++) {
      val = i;
      for (let f = (i - 1) * 8 + 1; f <= i * 8; f++) journal.step(f, read32);
      journal.confirm(i * 8);
    }
    let cur = preload * 8;
    const rbUs = [];
    const cycles = Math.round(300 * scale);
    for (let c = 0; c < cycles; c++) {
      const t0 = performance.now();
      val = 200 + c * 2 + 1;
      for (let f = cur + 1; f <= cur + 24; f++) journal.step(f, read32);
      journal.confirm(cur + 8);
      val = 200 + c * 2;
      for (let f = cur + 9; f <= cur + 24; f++) journal.step(f, read32);
      journal.confirm(cur + 24);
      rbUs.push((performance.now() - t0) * 1000);
      cur += 24;
    }
    const st = journal.status();
    h = fnvInt(h, published);
    h = fnvInt(h, st.correctedPolls);
    return {
      hash: h.toString(16),
      rollbackCycleUs: percentiles(rbUs),
      extra: { published, correctedPolls: st.correctedPolls },
    };
  },

  // 6. 4-seat 60Hz bot pipeline (dispatch + validate + reply + collect)
  async 'bots.pipeline.4seat60hz'(scale = 1) {
    let now = 0;
    const provider = botsMod.createBotControllerProvider({
      clock: () => now,
      defaultDeadlineMs: 12,
      maxConsecutiveTimeouts: 16,
      maxConsecutiveInvalid: 16,
    });
    const seats = [0, 1, 2, 3];
    for (const s of seats) {
      let handler;
      const handle = botsMod.createMemoryEndpoint(
        (msg) => {
          handler(msg);
        },
        { clone: false },
      );
      handler = botsMod.createLanePilotHandler(
        (reply) => handle.emitMessage(reply),
        () => {},
      );
      provider.assignSeat(s, {
        endpoint: handle.endpoint,
        observationSchema: botsMod.LANE_PILOT_SCHEMA,
        view: 'player',
      });
    }

    let h = fnvInit();
    const frames = Math.round(6000 * scale);
    const frameUs = [];
    for (let f = 0; f < frames; f++) {
      now = f * 16.6667;
      const t0 = performance.now();
      for (let s = 0; s < 4; s++) {
        const obs = {
          schema: botsMod.LANE_PILOT_SCHEMA,
          view: 'player',
          fields: {
            lateralOffset: Math.sin((f + s * 17) * 0.05) * 0.8,
            headingError: Math.cos((f + s * 11) * 0.03) * 0.3,
            upcomingCurve: Math.sin((f + s * 5) * 0.02) * 0.7,
            speedRatio: 0.55 + ((f + s) % 40) * 0.01,
            obstacleSide: f % 30 === s ? 1 : 0,
            offTrack: f % 97 === s,
          },
        };
        const res = provider.dispatch(s, { sourceFrame: f, targetFrame: f, observation: obs });
        if (!res.ok) throw new Error('dispatch failed: ' + res.reason);
      }
      const collected = provider.collectFrame(f);
      frameUs.push((performance.now() - t0) * 1000);
      for (let s = 0; s < 4; s++) {
        const p = collected.pads[s];
        h = fnvInt(h, p.buttons ^ (p.lx << 8));
      }
    }
    await provider.close();
    return {
      hash: h.toString(16),
      frameUs: percentiles(frameUs),
      extra: { frames },
    };
  },

  // 7. Bot tape recording + sequential & rollback replay (4 seats, 18,000 frames)
  'bots.replay.4seat'(scale = 1) {
    const recorder = botsMod.createInputRecorder();
    const frames = Math.round(18000 * scale);
    for (let f = 0; f < frames; f++) {
      for (let s = 0; s < 4; s++) {
        const changed = (f + s * 3) % 7 === 0;
        const k = Math.floor((f + s * 3) / 7);
        const pad = {
          buttons: (k + s) & 3,
          lx: ((k * 11 + s * 17) % 160) - 80,
          ly: 0,
          cx: 0,
          cy: 0,
        };
        recorder.record({ seat: s, frame: f, generation: 1, pad, source: 'bot' });
      }
    }
    const tape = recorder.exportTape();
    const replay = botsMod.createReplayController(tape);
    let h = fnvInit();
    // Sequential full replay
    for (let f = 0; f < frames; f++) {
      const pads = replay.padsForFrame(f);
      for (let s = 0; s < 4; s++) h = fnvInt(h, pads[s].buttons ^ (pads[s].lx << 8));
    }
    // 1,000 8-frame rollback replays
    const rbCount = Math.round(1000 * scale);
    for (let r = 0; r < rbCount; r++) {
      const start = (r * 13) % Math.max(1, frames - 16);
      for (let f = start; f < start + 8; f++) {
        for (let s = 0; s < 4; s++) {
          const p = replay.padAt(s, f);
          h = fnvInt(h, p.buttons ^ p.lx);
        }
      }
    }
    return { hash: h.toString(16) };
  },

  // 8. Nested/wide observation validation stress
  'bots.validateObservation.nested'(scale = 1) {
    let h = fnvInit();
    const obs = {
      schema: 'kart.player-view.v2',
      view: 'player',
      fields: {
        lateralOffset: 0.345,
        headingError: -0.123,
        upcomingCurve: 0.678,
        speedRatio: 0.88,
        offTrack: false,
        item: 'shell-green',
        lap: 2,
        place: 3,
        opponents: [
          { dist: 12.5, side: -0.4, speed: 0.91, tag: 'p1' },
          { dist: -4.2, side: 0.25, speed: 0.85, tag: 'p2' },
          { dist: 28.0, side: 0.0, speed: 0.95, tag: 'p4' },
        ],
        waypoints: [0.1, 0.2, 0.35, 0.5, 0.4, 0.2, 0.0, -0.15],
        note: 'turn ahead — watch out! 🏁',
      },
    };
    const iters = Math.round(20000 * scale);
    for (let i = 0; i < iters; i++) {
      obs.fields.lateralOffset = ((i % 200) - 100) / 100;
      const res = botsMod.validateObservation(obs);
      if (!res.ok) throw new Error(res.reason);
      h = fnvInt(h, res.value.fields.lap + res.value.fields.opponents.length);
    }
    return { hash: h.toString(16) };
  },

  // 9. Moment plugin bus with 8 plugins, streak-announcer, cards, history + live + round resets
  'plugins.moments.8plugins'(scale = 1) {
    let h = fnvInit();
    let bannerCount = 0;
    let cardCount = 0;
    const bus = pluginsMod.createMomentPlugins({
      matchId: 'bench-match',
      game: 'arena',
      actorLabel: (p) => ['Jo', 'Sam', 'Alex', 'Casey'][p] ?? null,
      onBanner: (r) => {
        bannerCount++;
        h = fnvStr(h, r.text);
      },
      onClipMark: (r) => {
        h = fnvStr(h, r.kind);
      },
      onSound: (r) => {
        h = fnvStr(h, r.cue);
      },
      onHaptic: (r) => {
        h = fnvStr(h, r.kind);
      },
      onCard: (r) => {
        cardCount++;
        h = fnvInt(h, r.longestMs + r.show.length);
      },
    });
    bus.register(pluginsMod.createStreakAnnouncerPlugin());
    for (let p = 1; p < 8; p++) {
      const idx = p;
      bus.register({
        id: `plugin-${idx}`,
        onMoment(moment, ctx) {
          if (moment.seq % (idx * 7 + 3) === 0) {
            ctx.banner(`Plugin ${idx} saw ${moment.kind} by ${moment.byLabel ?? 'none'}`, 'info');
            ctx.sound('chime');
          }
          if (idx === 2 && moment.kind === 'kill' && moment.by !== null && moment.on !== null && moment.by !== moment.on) {
            ctx.card({
              over: { view: moment.on },
              show: [
                { seat: moment.by, source: 'snap', label: `By: ${moment.byLabel}` },
                { seat: moment.on, source: 'snap', label: `On: ${moment.onLabel}` },
              ],
              words: `  ${moment.byLabel}   tagged\t${moment.onLabel}!  `,
              until: { kind: 'respawn', on: moment.on },
              longest: 8,
            });
          }
        },
      });
    }
    const kinds = ['kill', 'lead', 'lap', 'ko', 'respawn'];
    const msgUs = [];
    let roundStart = 10;
    const total = Math.round(12000 * scale);
    const histLimit = Math.round(500 * scale);
    for (let seq = 1; seq <= total; seq++) {
      if (seq % 1000 === 0) roundStart = seq * 8;
      const kind = kinds[seq % kinds.length];
      const msg = {
        seq,
        frame: roundStart + (seq % 1000) * 8,
        roundStart,
        event: {
          kind,
          by: seq & 3,
          on: (seq + 1) & 3,
          n: kind === 'lap' ? 36000 - (seq % 5000) : seq,
        },
      };
      const t0 = performance.now();
      bus.receive(msg, seq <= histLimit ? 'history' : 'live');
      msgUs.push((performance.now() - t0) * 1000);
    }
    const st = bus.stats();
    bus.close();
    h = fnvInt(h, bannerCount);
    h = fnvInt(h, cardCount);
    h = fnvInt(h, st.actions);
    return {
      hash: h.toString(16),
      msgUs: percentiles(msgUs),
      extra: { delivered: st.delivered, actions: st.actions, bannerCount, cardCount },
    };
  },

  // 10. Per-peer adaptive media policy & WebRTC stats parsing
  'media.adaptivePolicy.4seat'(scale = 1) {
    let h = fnvInit();
    let capWrites = 0;
    const fakeTrack = {
      readyState: 'live',
      getSettings: () => ({ height: 180 }),
      getConstraints: () => ({ width: { ideal: 240 }, height: { ideal: 180 } }),
      async applyConstraints() {
        capWrites++;
      },
    };
    const makeSender = () => ({
      getParameters: () => ({ encodings: [{}] }),
      async setParameters(p) {
        h = fnvInt(h, p.encodings[0].maxBitrate + p.encodings[0].maxFramerate);
      },
    });
    const camera = cameraMod.cameraControl(fakeTrack, true, { floorTier: 0 });
    const links = [0, 1, 2].map(() =>
      camera.attach(makeSender(), (tier) => {
        h = fnvInt(h, tier + 17);
      }),
    );
    const rxOnly = cameraMod.receiveOnlyControl((tier) => {
      h = fnvInt(h, tier + 31);
    });
    const videoWatchStates = [{}, {}, {}];
    const fakeVideos = [0, 1, 2].map(() => ({
      paused: false,
      srcObject: { getVideoTracks: () => [{ kind: 'video', readyState: 'live', muted: false }] },
    }));

    // Reuse a mutable report per link to avoid measuring fixture-construction noise
    const reports = [0, 1, 2].map(() => makeFakeStatsReport(0, 0.025, false, 0, 0, 0, 0, 60));
    const sampleUs = [];
    const cycles = Math.max(1, Math.round(10 * scale));
    for (let cycle = 0; cycle < cycles; cycle++) {
      let clipDropped = 0;
      for (let sec = 1; sec <= 300; sec++) {
        const totalSec = cycle * 300 + sec;
        const peer0Congested = sec >= 61 && sec <= 100;
        const localPressure = sec >= 101 && sec <= 130;
        if (localPressure && sec % 2 === 0) clipDropped += 2;
        for (let i = 0; i < 3; i++) {
          const rttSec = i === 0 && peer0Congested ? (sec > 80 ? 0.23 : 0.16) : 0.025;
          const bwLim = i === 0 && peer0Congested;
          const rep = reports[i];
          rep.get('pair-active').currentRoundTripTime = rttSec;
          const outV = rep.get('out-video');
          outV.timestamp = totalSec * 1000;
          outV.framesEncoded = totalSec * 8;
          outV.bytesSent = totalSec * 12000;
          outV.qualityLimitationReason = bwLim ? 'bandwidth' : 'none';
          const inV = rep.get('in-video');
          inV.timestamp = totalSec * 1000;
          inV.framesDecoded = totalSec * 8;
          inV.framesDropped = i === 0 && peer0Congested ? totalSec : 0;
        }
        const t0 = performance.now();
        for (let i = 0; i < 3; i++) {
          const report = reports[i];
          const route = routesMod.selectedRoute(report);
          h = fnvStr(h, route);
          links[i].observe(report);
          const kicked = cameraMod.watchRemoteVideo(
            videoWatchStates[i],
            fakeVideos[i],
            totalSec * 8,
            () => {},
            false,
          );
          if (kicked) h = fnvInt(h, 99);
        }
        const localSample = localPressure
          ? { phase: 'play', steps: 55, tickHz: 55, p95: 18.2, p50: 14.1, overBudget: 4, gap: 42, backlog: 4, clipActive: 1, clipDropped }
          : { phase: 'play', steps: 60, tickHz: 60, p95: 7.2, p50: 4.8, overBudget: 0, gap: 18, backlog: 0, clipActive: 1, clipDropped };
        camera.observe(localSample, 1000);
        rxOnly.observe(localSample, 1000);
        const st = camera.stats();
        h = fnvInt(h, st.callTier + st.callSendTier * 4 + st.callNetTier * 16 + st.callChanges);
        sampleUs.push((performance.now() - t0) * 1000);
      }
    }
    for (const l of links) l.close();
    return { hash: h.toString(16), sampleUs: percentiles(sampleUs), extra: { capWrites } };
  },

  // 11. End-to-End Integrated 4-seat 60Hz 5-minute (18,000-frame) Match Simulation
  async 'e2e.match4seat60hz'(scale = 1) {
    let h = fnvInit();
    const hostHist = seatsMod.inputHistory();
    const peers = [4, 2, 3].map((n) => ({
      ...seatsMod.seatState(n),
      connected: true,
      live: true,
      lastPad: 0,
      pad: ZERO_INPUT,
      channel: { queued: 1, send: () => true },
      rttMs: 22,
      lead: 2,
    }));
    let now = 0;
    const botProvider = botsMod.createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 12 });
    let botHandler;
    const botMem = botsMod.createMemoryEndpoint((m) => botHandler(m), { clone: false });
    botHandler = botsMod.createLanePilotHandler((reply) => botMem.emitMessage(reply), () => {});
    botProvider.assignSeat(3, { endpoint: botMem.endpoint, observationSchema: botsMod.LANE_PILOT_SCHEMA, view: 'player' });

    const bus = pluginsMod.createMomentPlugins({
      matchId: 'e2e-match',
      game: 'arena',
      actorLabel: (p) => ['P1', 'P2', 'P3', 'Bot4'][p] ?? null,
      onBanner: (r) => {
        h = fnvStr(h, r.text);
      },
      onClipMark: (r) => {
        h = fnvStr(h, r.kind);
      },
      onSound: (r) => {
        h = fnvStr(h, r.cue);
      },
    });
    bus.register(pluginsMod.createStreakAnnouncerPlugin());
    for (let i = 1; i <= 3; i++) {
      bus.register({
        id: `e2e-p${i}`,
        onMoment(m, ctx) {
          if (m.seq % (i * 11) === 0) ctx.banner(`${m.kind} #${m.seq}`, 'live');
        },
      });
    }

    let kills = 0;
    let leader = 0;
    const reader = {
      game: 'arena',
      signature: [[0x80000000, 0xabcdef01]],
      observe: () => ({ phase: 'play' }),
      watch(mem, seen, emit) {
        const k = mem.u32(0x80000010);
        if (k !== (seen.get('k') ?? 0)) {
          seen.set('k', k);
          emit({ kind: 'kill', by: k & 3, on: (k + 1) & 3, n: k });
        }
        const l = mem.u32(0x80000014);
        const pl = seen.get('l');
        if (pl !== undefined && pl !== l) emit({ kind: 'lead', by: l, on: pl, n: null });
        seen.set('l', l);
      },
    };
    const journal = eventsMod.confirmedReader(reader, (ev) => bus.receive(ev));
    const read32 = (addr) => {
      if (addr === 0x80000000) return 0xabcdef01;
      if (addr === 0x80000010) return kills;
      if (addr === 0x80000014) return leader;
      return 0;
    };

    const camTrack = {
      readyState: 'live',
      getSettings: () => ({ height: 180 }),
      getConstraints: () => ({}),
      async applyConstraints() {},
    };
    const camera = cameraMod.cameraControl(camTrack, true);
    const camLinks = [0, 1, 2].map(() =>
      camera.attach({ getParameters: () => ({ encodings: [{}] }), async setParameters() {} }, () => {}),
    );

    const frames = Math.round(18000 * scale);
    const tickUs = new Array(frames);
    const tickWindow = new Array(60);
    const earlyUs = [];
    const lateUs = [];
    let confirmedFrame = 0;

    for (let f = 1; f <= frames; f++) {
      now = f * 16.6667;
      const t0 = performance.now();

      const dRes = botProvider.dispatch(3, {
        sourceFrame: f,
        targetFrame: f,
        observation: {
          schema: botsMod.LANE_PILOT_SCHEMA,
          view: 'player',
          fields: {
            lateralOffset: Math.sin(f * 0.04) * 0.7,
            headingError: Math.cos(f * 0.03) * 0.2,
            upcomingCurve: Math.sin(f * 0.015) * 0.6,
            speedRatio: 0.75,
            obstacleSide: 0,
            offTrack: false,
          },
        },
      });
      const botPad = dRes.ok ? botProvider.collect(3, f).pad : ZERO_INPUT;

      for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        if (p.number === 4) {
          p.pad = botPad;
          p.lastPad = now;
        } else {
          const packed = seatsMod.pack({ buttons: f & 3, lx: ((f + i * 13) % 160) - 80, ly: 0, cx: 0, cy: 0 });
          if (seatsMod.valid(packed)) {
            p.pad = seatsMod.unpack(packed);
            p.lastPad = now;
          }
        }
        p.ackFrame = f - 2;
        const cHash = (f * 2654435761) >>> 0;
        p.compare.record(0, f, cHash, false);
        p.compare.record(1, f, cHash, false);
      }

      const local = { buttons: 1, lx: (f % 80) - 40, ly: 0, cx: 0, cy: 0 };
      const pads = seatsMod.readGrid(local, peers, f, now, true);
      hostHist.push(pads.map(seatsMod.pack));
      for (let i = 0; i < peers.length; i++) seatsMod.deliverFrames(peers[i], hostHist);
      hostHist.release(f, peers);
      const blk = lobbyMod.blockingSeat(peers, f, true);
      if (blk) h = fnvInt(h, blk);

      if (f % 80 === 0) kills++;
      if (f % 110 === 0) leader = (leader + 1) & 3;
      journal.step(f, read32);
      if (f % 240 === 0 && f >= confirmedFrame + 8) {
        for (let rf = f - 7; rf <= f; rf++) journal.step(rf, read32);
      }
      if (f % 8 === 0) {
        journal.confirm(f);
        confirmedFrame = f;
      }

      const elapsedTickUs = (performance.now() - t0) * 1000;
      tickWindow[(f - 1) % 60] = elapsedTickUs / 1000;
      if (f % 60 === 0) {
        const sec = f / 60;
        const dist = metricsMod.distribution(tickWindow);
        const gs = seatsMod.gridStats(peers, now, f, true);
        for (let i = 0; i < 3; i++) {
          const rep = makeFakeStatsReport(sec, i === 0 && sec % 40 > 25 ? 0.15 : 0.02, false, sec * 8, sec * 9000, sec * 8, 0, 40);
          const route = routesMod.selectedRoute(rep);
          h = fnvStr(h, route);
          camLinks[i].observe(rep);
        }
        camera.observe({ phase: 'play', steps: 60, tickHz: 60, p95: 7.5, p50: 5.0, overBudget: 0, gap: 17 }, 1000);
        const san = metricsMod.sanitize({ phase: 'play', frame: f, ...dist, ...gs, ...camera.stats() });
        h = fnvInt(h, san.compared + san.callTier + san.connectedSeats);
      }

      const fullUs = (performance.now() - t0) * 1000;
      tickUs[f - 1] = fullUs;
      if (f <= frames * 0.17) earlyUs.push(fullUs);
      else if (f > frames * 0.83) lateUs.push(fullUs);
    }

    const readerStatus = journal.status();
    const busStats = bus.stats();
    h = fnvInt(h, readerStatus.through);
    h = fnvInt(h, readerStatus.correctedPolls);
    h = fnvInt(h, readerStatus.pending);
    h = fnvInt(h, busStats.delivered);
    h = fnvInt(h, busStats.actions);
    for (let i = 0; i < peers.length; i++) h = fnvInt(h, peers[i].reader);

    for (const l of camLinks) l.close();
    bus.close();
    await botProvider.close();

    return {
      hash: h.toString(16),
      tickUs: percentiles(tickUs),
      earlyUs: percentiles(earlyUs),
      lateUs: percentiles(lateUs),
      extra: {
        busStats: bus.stats(),
        readerStatus,
      },
    };
  },

  // 12. 4-player group-call full stats polling (selectedRoute + cameraControl + inbound-rtp deltas + watchRemoteVideo)
  async 'calls.groupCall.sample'(scale = 1) {
    let h = fnvInit();
    const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 97\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    class FakeStream {
      constructor(tracks = []) {
        this.tracks = tracks;
      }
      addTrack(t) {
        this.tracks.push(t);
      }
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === 'audio');
      }
      getVideoTracks() {
        return this.tracks.filter((t) => t.kind === 'video');
      }
    }
    const freshStream = () =>
      new FakeStream([
        { kind: 'audio', enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } },
        { kind: 'video', enabled: true, readyState: 'live', getSettings: () => ({ height: 180 }), getConstraints: () => ({}), async applyConstraints() {}, stop() { this.readyState = 'ended'; } },
      ]);
    const fakeVideo = () => ({ srcObject: null, paused: false, parentElement: { hidden: false }, async play() {} });

    const peerReports = [0, 1, 2].map(() => makeFakeStatsReport(0, 0.025, false, 0, 0, 0, 0, 70));
    let reportIdx = 0;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const pollCbs = [];
    globalThis.setInterval = (fn) => {
      pollCbs.push(fn);
      return pollCbs.length;
    };
    globalThis.clearInterval = () => {};

    class FakePeer {
      iceGatheringState = 'complete';
      constructor() {
        this.repIdx = reportIdx++ % 3;
      }
      addTrack() {
        return { getParameters: () => ({ encodings: [{}] }), async setParameters() {} };
      }
      async setLocalDescription() {
        this.localDescription = { sdp };
        if (this.remote) this.state('connected');
      }
      async setRemoteDescription(desc) {
        this.remote = desc;
        for (const t of freshStream().getTracks()) this.ontrack({ track: t });
        if (desc.type === 'answer') this.state('connected');
      }
      async getStats() {
        return peerReports[this.repIdx];
      }
      state(name) {
        this.connectionState = name;
        this.onconnectionstatechange?.();
      }
      close() {
        this.state('closed');
      }
    }

    const prevRTC = globalThis.RTCPeerConnection;
    const prevMS = globalThis.MediaStream;
    const prevMD = navigator.mediaDevices;
    globalThis.RTCPeerConnection = FakePeer;
    globalThis.MediaStream = FakeStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { async getUserMedia() { return freshStream(); } },
    });

    const people = [];
    try {
      for (const seat of [1, 2, 3, 4]) {
        const others = [1, 2, 3, 4].filter((n) => n !== seat);
        const p = { seat, localVideo: fakeVideo(), remoteVideos: new Map(others.map((n) => [n, fakeVideo()])) };
        p.call = callsMod.createGroupCall({
          ...p,
          onState() {},
          send(target, payload) {
            queueMicrotask(() => people[target - 1].call.receive(seat, payload));
            return true;
          },
        });
        p.call.setPeers(others);
        people.push(p);
      }
      await Promise.all(people.map((p) => p.call.join()));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // Seat 1's poll callback polls 3 live peer links per simulated second
      const seat1Poll = pollCbs[0];
      const ticks = Math.round(1500 * scale);
      const sampleUs = [];
      for (let sec = 1; sec <= ticks; sec++) {
        const congested = sec % 120 >= 40 && sec % 120 <= 80;
        for (let i = 0; i < 3; i++) {
          const rep = peerReports[i];
          rep.get('pair-active').currentRoundTripTime = i === 0 && congested ? 0.18 : 0.025;
          const outV = rep.get('out-video');
          outV.timestamp = sec * 1000;
          outV.framesEncoded = sec * 8;
          outV.bytesSent = sec * 10000;
          outV.qualityLimitationReason = i === 0 && congested ? 'bandwidth' : 'none';
          const inV = rep.get('in-video');
          inV.framesDecoded = sec * 8;
          inV.framesDropped = i === 0 && congested ? sec : 0;
        }
        const t0 = performance.now();
        seat1Poll();
        await Promise.resolve();
        await Promise.resolve();
        const st = people[0].call.stats();
        sampleUs.push((performance.now() - t0) * 1000);
        h = fnvInt(h, (st.callVideoFrames || 0) + (st.callNetTier || 0) * 17 + (st.callDirect || 0));
      }
      return { hash: h.toString(16), sampleUs: percentiles(sampleUs) };
    } finally {
      for (const p of people) p.call.close();
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.RTCPeerConnection = prevRTC;
      globalThis.MediaStream = prevMS;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, writable: true, value: prevMD });
    }
  },

  // 13. Bot tape serialize + parseTape stress (4 seats, 10-minute tape)
  'bots.tape.parseSerialize'(scale = 1) {
    const recorder = botsMod.createInputRecorder();
    const frames = Math.round(18000 * scale);
    for (let f = 0; f < frames; f++) {
      for (let s = 0; s < 4; s++) {
        const k = Math.floor((f + s * 3) / 6);
        recorder.record({
          seat: s,
          frame: f,
          generation: 1,
          pad: { buttons: (k + s) & 7, lx: ((k * 13 + s * 17) % 160) - 80, ly: 0, cx: 0, cy: 0 },
          source: 'bot',
        });
      }
    }
    const tape = recorder.exportTape();
    const json = botsMod.serializeTape(tape);
    const parsed = botsMod.parseTape(json);
    let h = fnvInit();
    for (const tr of parsed.tracks) {
      h = fnvInt(h, tr.changes.length);
      h = fnvInt(h, tr.changes[tr.changes.length - 1].pad.lx);
    }
    return { hash: h.toString(16), extra: { jsonKiB: +(json.length / 1024).toFixed(1) } };
  },

  // 14. Picture surface RGBA8 pixelHash (64x64 textures = 16 KiB each)
  'plugins.pictures.pixelHash'(scale = 1) {
    const tex = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < tex.length; i++) tex[i] = (i * 37 + 13) & 0xff;
    let h = fnvInit();
    const iters = Math.round(1500 * scale);
    for (let i = 0; i < iters; i++) {
      tex[i & 16383] = i & 0xff;
      const digest = picturesMod.pixelHash(tex);
      h = fnvStr(h, digest);
    }
    return { hash: h.toString(16) };
  },

  // 15. Heavy 4-seat recorder-core workload: mixed dense/sparse recording, gap fill, rollback re-records, partial exports, trusted path & tape roundtrip
  'bots.recorder.4seatHeavy'(scale = 1) {
    let h = fnvInit();
    const recorder = botsMod.createInputRecorder();
    const frames = Math.round(24000 * scale);
    const padBuf = { buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 };
    const neutral = botsMod.NEUTRAL_PAD;

    for (let f = 0; f < frames; f++) {
      // Seat 0: dense changes every 2 frames + periodic neutral-timeout fallback
      if (f % 45 === 44) {
        const rec = recorder.record({ seat: 0, frame: f, generation: 1, pad: neutral, source: 'neutral-timeout' });
        h = fnvInt(h, rec.frame ^ rec.pad.buttons);
      } else {
        const k = f >> 1;
        padBuf.buttons = (k * 3) & 15;
        padBuf.lx = ((k * 13) % 160) - 80;
        padBuf.ly = ((k * 7) % 120) - 60;
        padBuf.cx = k % 9 === 0 ? 40 : 0;
        padBuf.cy = 0;
        const rec = recorder.record({ seat: 0, frame: f, generation: 1, pad: padBuf, source: 'bot' });
        if ((f & 15) === 0) {
          h = fnvInt(h, rec.pad.buttons ^ (rec.pad.lx << 8) ^ (rec.pad.ly << 16) ^ (rec.pad.cx << 24) ^ rec.pad.cy);
        }
      }

      // Seat 1: moderate cadence with periodic 3-frame gaps to trigger neutral-missing fill
      if ((f & 31) < 28) {
        const k = Math.floor(f / 5);
        padBuf.buttons = (k + 1) & 7;
        padBuf.lx = ((k * 17) % 160) - 80;
        padBuf.ly = 0;
        padBuf.cx = 0;
        padBuf.cy = 0;
        recorder.record({ seat: 1, frame: f, generation: 1, pad: padBuf, source: 'bot' });
      }

      // Seat 2: long steady holds (heavy delta compaction) + generation bumps
      const k2 = Math.floor(f / 24);
      const gen2 = 1 + Math.floor(f / 4000);
      padBuf.buttons = k2 & 3;
      padBuf.lx = ((k2 * 19) % 120) - 60;
      padBuf.ly = 0;
      padBuf.cx = 0;
      padBuf.cy = 0;
      recorder.record({ seat: 2, frame: f, generation: gen2, pad: padBuf, source: 'bot' });

      // Seat 3: mixed changes + idempotent committed re-records and padFor/has lookups
      const k3 = Math.floor(f / 6);
      padBuf.buttons = (k3 * 5) & 7;
      padBuf.lx = ((k3 * 11) % 160) - 80;
      padBuf.ly = ((k3 * 5) % 80) - 40;
      padBuf.cx = 0;
      padBuf.cy = 0;
      const r3 = recorder.record({ seat: 3, frame: f, generation: 1, pad: padBuf, source: 'bot' });
      if (f >= 4 && (f & 7) === 0) {
        const back = f - 3;
        if (recorder.has(3, back)) {
          const prev = recorder.padFor(3, back);
          if (prev) {
            const again = recorder.record(prev);
            h = fnvInt(h, again.pad.lx ^ again.frame);
          }
        }
      } else if ((f & 31) === 1) {
        h = fnvInt(h, r3.pad.lx ^ r3.pad.ly);
      }

      // Partial mid-match exportTape snapshots (immutability & copy cost)
      if (f > 0 && f % 4000 === 0) {
        const partial = recorder.exportTape();
        for (let t = 0; t < partial.tracks.length; t++) {
          const tr = partial.tracks[t];
          h = fnvInt(h, tr.changes.length ^ tr.lastFrame);
        }
      }
    }

    const tape = recorder.exportTape();
    const json = botsMod.serializeTape(tape);
    const parsed = botsMod.parseTape(json);
    h = fnvInt(h, json.length);
    for (let t = 0; t < parsed.tracks.length; t++) {
      const tr = parsed.tracks[t];
      const ch = tr.changes;
      h = fnvInt(h, tr.seat ^ (ch.length << 4) ^ tr.lastFrame);
      // Sample changes across the entire parsed tape (first, stride, last) so pad axes, source, or generation regressions fail checksum.
      const stride = Math.max(1, ch.length >> 7);
      for (let ci = 0; ci < ch.length; ci += stride) {
        const c = ch[ci];
        const p = c.pad;
        h = fnvInt(h, c.frame ^ (c.generation << 16) ^ p.buttons ^ (p.lx << 5) ^ (p.ly << 11) ^ (p.cx << 17) ^ (p.cy << 23));
        h = fnvStr(h, c.source);
      }
      const last = ch[ch.length - 1];
      if (last) {
        const p = last.pad;
        h = fnvInt(h, last.frame ^ (last.generation << 16) ^ p.buttons ^ (p.lx << 5) ^ (p.ly << 11) ^ (p.cx << 17) ^ (p.cy << 23));
        h = fnvStr(h, last.source);
      }
    }

    // Also exercise internal trusted recorder path (recordTrusted / hasTrusted / padForTrusted)
    const trusted = recorderCoreMod.createInternalInputRecorder();
    const trustedPads = Array.from({ length: 16 }, (_, idx) =>
      Object.freeze({
        buttons: idx & 7,
        lx: ((idx * 17) % 160) - 80,
        ly: ((idx * 9) % 120) - 60,
        cx: (idx & 3) === 0 ? 40 : -20,
        cy: (idx & 1) === 0 ? 15 : -15,
      }),
    );
    const trustedFrames = Math.round(12000 * scale);
    for (let f = 0; f < trustedFrames; f++) {
      for (let s = 0; s < 4; s++) {
        if (s === 1 && (f & 63) === 62) continue; // periodic gap
        const pad = trustedPads[(Math.floor(f / (s + 2)) + s * 3) & 15];
        const saved = trusted.recordTrusted(s, f, 1, pad, 'bot');
        if ((f & 63) === 0) {
          h = fnvInt(h, saved.buttons ^ (saved.lx << 4) ^ (saved.ly << 10) ^ (saved.cx << 16) ^ (saved.cy << 22));
          if (f > 2 && trusted.hasTrusted(s, f - 2)) {
            const prev = trusted.padForTrusted(s, f - 2);
            if (prev) {
              const again = trusted.recordTrusted(s, prev.frame, prev.generation, prev.pad, prev.source);
              h = fnvInt(h, again.lx ^ (again.cx << 8) ^ (again.cy << 16));
            }
          }
        }
      }
    }
    const trustedTape = trusted.exportTape();
    for (let t = 0; t < trustedTape.tracks.length; t++) {
      const tr = trustedTape.tracks[t];
      const ch = tr.changes;
      const last = ch[ch.length - 1];
      h = fnvInt(h, ch.length ^ (last ? last.pad.cx ^ (last.pad.cy << 8) : 0));
    }
    return { hash: h.toString(16), extra: { jsonKiB: +(json.length / 1024).toFixed(1) } };
  },

  // 16. Worker endpoint message framing, clone/validation, listener dispatch & error isolation
  async 'bots.workerEndpoint.roundtrip'(scale = 1) {
    let h = fnvInit();
    const limits = botsMod.DEFAULT_CONTROL_LIMITS;
    const iters = Math.round(4000 * scale);

    // 1. Memory endpoint with clone: true (structuredClone both directions + envelope/pad validation)
    const memCloned = botsMod.createMemoryEndpoint(
      (msg, ctx) => {
        if (msg.kind === 'bot.step') {
          ctx.reply({
            version: 1,
            kind: 'bot.input',
            seat: msg.seat,
            generation: msg.generation,
            targetFrame: msg.targetFrame,
            pad: {
              buttons: (msg.targetFrame & 3) | 1,
              lx: ((msg.targetFrame * 7) % 160) - 80,
              ly: 0,
              cx: 0,
              cy: 0,
            },
          });
        }
      },
      { clone: true },
    );
    const unsubCloned = memCloned.endpoint.onMessage((raw) => {
      const env = botsMod.parseBotEnvelope(raw);
      if (env.ok && env.kind === 'bot.input') {
        const pv = botsMod.validatePadInput(env.rawPad, limits);
        if (pv.ok) h = fnvInt(h, pv.value.buttons ^ (pv.value.lx << 4));
      }
    });
    const cloneIters = Math.max(100, Math.round(1200 * scale));
    const stepTemplate = {
      version: 1,
      kind: 'bot.step',
      seat: 0,
      generation: 1,
      sourceFrame: 0,
      targetFrame: 0,
      deadlineMs: 12,
      controls: limits,
      observation: {
        schema: botsMod.LANE_PILOT_SCHEMA,
        view: 'player',
        fields: { lateralOffset: 0.25, headingError: -0.1, upcomingCurve: 0.4, speedRatio: 0.8, obstacleSide: 0, offTrack: false },
      },
    };
    for (let f = 0; f < cloneIters; f++) {
      stepTemplate.sourceFrame = f;
      stepTemplate.targetFrame = f;
      memCloned.endpoint.postMessage(stepTemplate);
    }
    memCloned.received.length = 0;
    unsubCloned();
    await memCloned.endpoint.terminate();

    // 2. WebWorker-like synthetic port: multi-listener fanout, dynamic subscribe/unsubscribe, error isolation, backpressure queue
    const webListeners = { message: new Set(), messageerror: new Set(), error: new Set() };
    const queue = [];
    const fakeWebPort = {
      postMessage(msg) {
        queue.push({
          data: {
            version: 1,
            kind: 'bot.input',
            seat: msg.seat,
            generation: msg.generation,
            targetFrame: msg.targetFrame,
            pad: {
              buttons: msg.targetFrame & 7,
              lx: ((msg.targetFrame * 11) % 160) - 80,
              ly: 0,
              cx: 0,
              cy: 0,
            },
          },
        });
      },
      addEventListener(type, fn) {
        webListeners[type]?.add(fn);
      },
      removeEventListener(type, fn) {
        webListeners[type]?.delete(fn);
      },
      start() {},
      close() {
        webListeners.message.clear();
        webListeners.messageerror.clear();
        webListeners.error.clear();
      },
    };
    const webEp = botsMod.createWebWorkerEndpoint(fakeWebPort);
    let webDelivered = 0;
    let isolatedErrors = 0;
    let preventedErrors = 0;
    const unsubWeb1 = webEp.onMessage((raw) => {
      webDelivered++;
      const env = botsMod.parseBotEnvelope(raw);
      if (env.ok && env.kind === 'bot.input') {
        const pv = botsMod.validatePadInput(env.rawPad, limits);
        if (pv.ok) h = fnvInt(h, pv.value.buttons ^ pv.value.lx);
      }
    });
    const unsubWebErr = webEp.onError((ev) => {
      h = fnvInt(h, ev ? 7 : 3);
    });

    // Single-listener bursts with backpressure queueing
    for (let f = 0; f < iters; f++) {
      stepTemplate.sourceFrame = f;
      stepTemplate.targetFrame = f;
      webEp.postMessage(stepTemplate);
      if (queue.length >= 16 || f === iters - 1) {
        for (let q = 0; q < queue.length; q++) {
          const ev = queue[q];
          for (const fn of webListeners.message) fn(ev);
        }
        queue.length = 0;
      }
    }

    // Multi-listener fanout with throwing subscriber + mid-stream subscribe/unsubscribe churn
    let fanoutCount = 0;
    const unsubWeb2 = webEp.onMessage((raw) => {
      fanoutCount++;
      if ((fanoutCount & 7) === 0) throw new Error('isolated-listener-fault');
      h = fnvInt(h, raw && typeof raw === 'object' ? 13 : 1);
    });
    const unsubWeb3 = webEp.onMessage((raw) => {
      // Must still run even when listener 2 throws!
      if (raw && typeof raw === 'object' && 'targetFrame' in raw) {
        h = fnvInt(h, raw.targetFrame);
      }
    });
    const fanoutIters = Math.round(1500 * scale);
    for (let f = 0; f < fanoutIters; f++) {
      let tempUnsub = null;
      if ((f & 15) === 0) {
        tempUnsub = webEp.onMessage(() => {
          h = fnvInt(h, f & 0xff);
        });
      }
      stepTemplate.targetFrame = f;
      webEp.postMessage(stepTemplate);
      const ev = queue.pop();
      for (const fn of webListeners.message) {
        try {
          fn(ev);
        } catch {
          isolatedErrors++;
        }
      }
      if (tempUnsub) tempUnsub();
      if ((f & 63) === 0) {
        const errEv = {
          preventDefault() {
            preventedErrors++;
          },
        };
        for (const fn of webListeners.error) fn(errEv);
      }
    }
    unsubWeb1();
    unsubWeb2();
    unsubWeb3();
    unsubWebErr();
    await webEp.terminate();

    // 3. NodeWorker-like synthetic emitter roundtrip
    const nodeListeners = { message: new Set(), messageerror: new Set(), error: new Set(), exit: new Set() };
    const fakeNodeWorker = {
      threadId: 7,
      postMessage(msg) {
        const reply = {
          version: 1,
          kind: 'bot.input',
          seat: msg.seat,
          generation: msg.generation,
          targetFrame: msg.targetFrame,
          pad: { buttons: (msg.targetFrame & 1) + 2, lx: ((msg.targetFrame * 5) % 160) - 80, ly: 0, cx: 0, cy: 0 },
        };
        for (const fn of nodeListeners.message) fn(reply);
      },
      on(ev, fn) {
        nodeListeners[ev]?.add(fn);
      },
      off(ev, fn) {
        nodeListeners[ev]?.delete(fn);
      },
      async terminate() {
        this.threadId = -1;
        return 0;
      },
    };
    const nodeEp = botsMod.createNodeWorkerEndpoint(fakeNodeWorker);
    const unsubNode = nodeEp.onMessage((raw) => {
      const env = botsMod.parseBotEnvelope(raw);
      if (env.ok && env.kind === 'bot.input') {
        const pv = botsMod.validatePadInput(env.rawPad, limits);
        if (pv.ok) h = fnvInt(h, pv.value.buttons ^ pv.value.lx);
      }
    });
    for (let f = 0; f < iters; f++) {
      stepTemplate.targetFrame = f;
      nodeEp.postMessage(stepTemplate);
    }
    unsubNode();
    await nodeEp.terminate();

    h = fnvInt(h, webDelivered);
    h = fnvInt(h, isolatedErrors);
    h = fnvInt(h, preventedErrors);
    return { hash: h.toString(16), extra: { webDelivered, isolatedErrors, preventedErrors } };
  },

  // 17. Picture surfaces, cleanPictureAsks, pictureExtent, validPictureSurface & aligned/clamped pixelHash
  'plugins.pictures.surfacesAndAsks'(scale = 1) {
    let h = fnvInit();
    const listed = picturesMod.pictureSurfaces();
    const lookupPairs = [
      ['mk64.portraits', 'mk64'],
      ['dkr.portraits', 'dkr'],
      ['mk64.results', 'mk64'],
      ['mk64.signs', 'mk64'],
      ['mk64.portraits', 'dkr'],
      ['unknown.surface', 'mk64'],
    ];
    const validAskInputs = [
      [{ surface: 'mk64.results', show: 'video' }],
      [
        { surface: 'mk64.portraits', show: 'face', who: 'each' },
        { surface: 'mk64.signs', show: 'video' },
      ],
      [
        { surface: 'dkr.portraits', show: 'video', who: 'each' },
        { surface: 'mk64.results', show: 'face' },
        { surface: 'mk64.signs', show: 'video' },
        { surface: 'custom.slot-4', show: 'face', who: 'each' },
      ],
    ];
    const invalidAskInputs = [
      [],
      [{ surface: 'mk64.results', show: 'video' }, { surface: 'mk64.results', show: 'face' }], // duplicate
      [{ surface: 'BAD_ID!', show: 'video' }],
      [{ surface: 'mk64.results', show: 'invalid' }],
      [{ surface: 'mk64.results', show: 'video', who: 'all' }],
      [
        { surface: 'a1', show: 'video' },
        { surface: 'a2', show: 'video' },
        { surface: 'a3', show: 'video' },
        { surface: 'a4', show: 'video' },
        { surface: 'a5', show: 'video' },
      ],
    ];
    const signLists = Object.values(picturesMod.pictureSurface('mk64.signs', 'mk64').textures);
    const quadList = [
      { pixels: '11223344', size: [32, 32], at: [0, 0] },
      { pixels: '55667788', size: [32, 32], at: [32, 0] },
      { pixels: '99aabbcc', size: [32, 32], at: [0, 32] },
      { pixels: 'ddeeff00', size: [32, 32], at: [32, 32] },
    ];
    const invalidSurface = {
      id: 'mk64.bad',
      game: 'mk64',
      per: 'leader',
      paint: [64, 64],
      keep: 0,
      textures: {
        dup: [
          { pixels: 'aaaaaaaa', size: [32, 32], at: [0, 0] },
          { pixels: 'aaaaaaaa', size: [32, 32], at: [32, 0] },
        ],
      },
    };

    const metaIters = Math.round(12000 * scale);
    for (let i = 0; i < metaIters; i++) {
      const [id, game] = lookupPairs[i % lookupPairs.length];
      const surf = picturesMod.pictureSurface(id, game);
      if (surf) h = fnvInt(h, surf.paint[0] + surf.keep);

      const cleaned = picturesMod.cleanPictureAsks(validAskInputs[i % validAskInputs.length]);
      if (!cleaned) throw new Error('expected valid picture asks to be accepted');
      for (let k = 0; k < cleaned.length; k++) {
        const ask = cleaned[k];
        h = fnvStr(h, ask.surface);
        h = fnvInt(
          h,
          (ask.show === 'face' ? 0x1000 : 0x2000) ^ (ask.who === 'each' ? 0x4000 : 0x8000),
        );
      }

      const bad = picturesMod.cleanPictureAsks(invalidAskInputs[i % invalidAskInputs.length]);
      if (bad !== null) throw new Error('expected invalid picture asks to be rejected');

      const ext = picturesMod.pictureExtent(i % 5 === 0 ? quadList : signLists[i % signLists.length]);
      h = fnvInt(h, (ext[0] << 8) | ext[1]);

      if ((i & 3) === 0) {
        // Use period 20 (coprime to listed.length=4 after >>2) so every listed surface including mk64.signs AND invalidSurface is validated.
        const targetSurf = i % 20 === 16 ? invalidSurface : listed[(i >> 2) % listed.length];
        h = fnvInt(h, picturesMod.validPictureSurface(targetSurf) ? 1 : 0);
      }
    }

    // Aligned Uint8Array & Uint8ClampedArray RGBA8 textures + unaligned subarray + odd tail
    const alignedU8 = new Uint8Array(64 * 64 * 4);
    const alignedClamped = new Uint8ClampedArray(64 * 64 * 4);
    for (let i = 0; i < alignedU8.length; i++) {
      alignedU8[i] = (i * 29 + 7) & 0xff;
      alignedClamped[i] = (i * 41 + 19) & 0xff;
    }
    const unalignedView = alignedU8.subarray(1, alignedU8.length - 2);
    const hashIters = Math.round(800 * scale);
    for (let i = 0; i < hashIters; i++) {
      alignedU8[i & 16383] = i & 0xff;
      alignedClamped[(i * 7) & 16383] = (i * 3) & 0xff;
      h = fnvStr(h, picturesMod.pixelHash(alignedU8));
      h = fnvStr(h, picturesMod.pixelHash(alignedClamped));
      if ((i & 15) === 0) h = fnvStr(h, picturesMod.pixelHash(unalignedView));
    }
    return { hash: h.toString(16) };
  },

  // 18. Call lifecycle & ICE/route churn + guest-clock wake/schedule + lobby pacing/state transitions
  async 'calls.lifecycle.churn'(scale = 1) {
    let h = fnvInit();
    const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 97\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n';
    class FakeStream {
      constructor(tracks = []) {
        this.tracks = tracks;
      }
      addTrack(t) {
        this.tracks.push(t);
      }
      getTracks() {
        return this.tracks;
      }
      getAudioTracks() {
        return this.tracks.filter((t) => t.kind === 'audio');
      }
      getVideoTracks() {
        return this.tracks.filter((t) => t.kind === 'video');
      }
    }
    const freshStream = () =>
      new FakeStream([
        { kind: 'audio', enabled: true, readyState: 'live', stop() { this.readyState = 'ended'; } },
        {
          kind: 'video',
          enabled: true,
          readyState: 'live',
          getSettings: () => ({ height: 180 }),
          getConstraints: () => ({}),
          async applyConstraints() {},
          stop() { this.readyState = 'ended'; },
        },
      ]);
    const fakeVideo = () => ({ srcObject: null, paused: false, async play() {} });

    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const intervals = new Map();
    let nextTimerId = 1;
    globalThis.setInterval = (fn) => {
      const id = nextTimerId++;
      intervals.set(id, fn);
      return id;
    };
    globalThis.clearInterval = (id) => {
      intervals.delete(id);
    };
    globalThis.setTimeout = () => nextTimerId++;
    globalThis.clearTimeout = () => {};

    // Prebuilt route report templates for ICE candidate churn (direct, relay, multi-transport, nominated, unknown)
    const reportTemplates = [
      makeFakeStatsReport(1, 0.022, false, 10, 12000, 10, 0, 48),
      (() => {
        const m = makeFakeStatsReport(1, 0.095, false, 10, 12000, 10, 0, 48);
        m.get('remote-0').candidateType = 'relay';
        return m;
      })(),
      (() => {
        const m = makeFakeStatsReport(1, 0.045, false, 10, 12000, 10, 0, 48);
        m.delete('transport-0');
        return m;
      })(),
      (() => {
        const m = makeFakeStatsReport(1, 0.035, false, 10, 12000, 10, 0, 48);
        m.delete('transport-0');
        m.get('pair-active').selected = false;
        return m;
      })(),
      (() => {
        const m = makeFakeStatsReport(1, 0.14, true, 10, 12000, 10, 2, 48);
        m.delete('remote-0');
        return m;
      })(),
    ];
    let activeReportIdx = 0;

    class FakePeer {
      iceGatheringState = 'complete';
      addTrack() {
        return { getParameters: () => ({ encodings: [{}] }), async setParameters() {} };
      }
      async setLocalDescription() {
        this.localDescription = { sdp };
        if (this.remote) this.state('connected');
      }
      async setRemoteDescription(desc) {
        this.remote = desc;
        for (const t of freshStream().getTracks()) this.ontrack({ track: t });
        if (desc.type === 'answer') this.state('connected');
      }
      async getStats() {
        return reportTemplates[activeReportIdx];
      }
      state(name) {
        this.connectionState = name;
        this.onconnectionstatechange?.();
      }
      close() {
        this.state('closed');
      }
    }

    const prevRTC = globalThis.RTCPeerConnection;
    const prevMS = globalThis.MediaStream;
    const prevMD = navigator.mediaDevices;
    globalThis.RTCPeerConnection = FakePeer;
    globalThis.MediaStream = FakeStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { async getUserMedia() { return freshStream(); } },
    });

    let hostCall = null;
    let guestCall = null;
    try {
      const hostSide = { local: fakeVideo(), remote: fakeVideo() };
      const guestSide = { local: fakeVideo(), remote: fakeVideo() };
      hostCall = callsMod.createCall({
        guest: false,
        localVideo: hostSide.local,
        remoteVideo: hostSide.remote,
        onState(st) {
          h = fnvStr(h, st.phase);
        },
        send(payload) {
          queueMicrotask(() => guestCall.receive(payload));
          return true;
        },
      });
      guestCall = callsMod.createCall({
        guest: true,
        localVideo: guestSide.local,
        remoteVideo: guestSide.remote,
        onState(st) {
          h = fnvStr(h, st.phase);
        },
        send(payload) {
          queueMicrotask(() => hostCall.receive(payload));
          return true;
        },
      });

      const drainMicrotasks = async () => {
        for (let k = 0; k < 6; k++) await Promise.resolve();
      };

      // Part A: Call reconnect & ICE/route churn
      const sessions = Math.max(2, Math.round(40 * scale));
      for (let s = 0; s < sessions; s++) {
        await Promise.all([hostCall.join(), guestCall.join()]);
        await drainMicrotasks();
        for (let t = 0; t < 15; t++) {
          activeReportIdx = (s + t) % reportTemplates.length;
          const rep = reportTemplates[activeReportIdx];
          const outV = rep.get('out-video');
          outV.timestamp = (s * 20 + t + 1) * 1000;
          outV.framesEncoded = (s * 20 + t + 1) * 8;
          outV.bytesSent = (s * 20 + t + 1) * 10000;
          const inV = rep.get('in-video');
          inV.framesDecoded = (s * 20 + t + 1) * 8;
          const inA = rep.get('in-audio');
          inA.totalSamplesReceived = (s * 20 + t + 1) * 48000;
          inA.concealedSamples = (s * 20 + t + 1) * 12;
          for (const fn of intervals.values()) fn();
          await drainMicrotasks();
          hostCall.observe({ phase: 'play', steps: 60, p95: t > 8 ? 16.5 : 7.0, overBudget: t > 8 ? 3 : 0, gap: 18 }, 1000);
          if ((t & 3) === 0) {
            hostCall.mute((t & 4) !== 0);
            const media = hostCall.media();
            h = fnvInt(h, media.participants.length);
          }
          const st = hostCall.stats();
          h = fnvInt(
            h,
            (st.callVideoFrames || 0) +
              (st.callAudioSamples || 0) +
              (st.callAudioConcealed || 0) * 5 +
              (st.callDirect || 0) * 3 +
              (st.callRelay || 0) * 7 +
              (st.callTier || 0),
          );
        }
        if ((s & 1) === 0) hostCall.leave();
        else guestCall.leave();
        await drainMicrotasks();
      }
      hostCall.close();
      guestCall.close();

      // Heavy route classification + routeCounts + routeLabel churn
      const routeIters = Math.round(6000 * scale);
      const pathScratch = ['direct', 'relay', 'unknown'];
      for (let i = 0; i < routeIters; i++) {
        const r = routesMod.selectedRoute(reportTemplates[i % reportTemplates.length]);
        pathScratch[i % 3] = r;
        const counts = routesMod.routeCounts('call', pathScratch);
        const lbl = routesMod.routeLabel(counts, 'call');
        h = fnvStr(h, lbl);
      }

      // Part B: guest-clock wake / schedule / coalesce churn (MessageChannel + fallback modes)
      const clockIters = Math.round(15000 * scale);
      for (const useChannel of [true, false]) {
        const timers = new Map();
        const jobs = [];
        let tid = 0;
        let ticks = 0;
        class FakeChan {
          port1 = { close() {} };
          port2 = {
            postMessage: () => jobs.push(this.port1.onmessage),
            close() {},
          };
        }
        const clk = guestClockMod.guestClock(
          () => {
            ticks++;
          },
          {
            MessageChannel: useChannel ? FakeChan : null,
            setTimeout(fn, ms) {
              timers.set(++tid, { fn, ms });
              return tid;
            },
            clearTimeout(id) {
              timers.delete(id);
            },
          },
        );
        for (let i = 0; i < clockIters; i++) {
          clk.schedule(false, (i & 7) === 0);
          clk.wake();
          clk.wake(); // coalesced
          clk.schedule(true, false);
          if (useChannel) {
            while (jobs.length) jobs.pop()();
          } else {
            for (const [k, entry] of timers) {
              timers.delete(k);
              entry.fn();
            }
          }
        }
        clk.close();
        h = fnvInt(h, ticks);
      }

      // Part C: lobby seat state transitions & adaptive pacing / drift estimation
      const digestA = 'a'.repeat(64);
      const digestB = 'b'.repeat(64);
      const lobbyCycles = Math.round(1500 * scale);
      for (let i = 0; i < lobbyCycles; i++) {
        const room = lobbyMod.raceLobby(4);
        for (let s = 1; s <= 4; s++) room.check(s, true);
        room.check(2, false);
        room.check(2, true);
        const partial = (i & 3) === 0;
        room.lock(partial ? [1, 2, 3] : undefined);
        const seatsToLoad = partial ? [1, 2, 3] : [1, 2, 3, 4];
        for (let j = 0; j < seatsToLoad.length; j++) {
          const seat = seatsToLoad[j];
          if (j === 1 && (i & 7) === 0) {
            const drift = room.loaded(seat, digestB);
            h = fnvStr(h, drift ?? '');
          }
          const res = room.loaded(seat, digestA);
          h = fnvStr(h, res ?? '');
        }
        h = fnvInt(h, room.expected().length ^ (room.phase === 'racing' ? 1 : 0));
      }

      const pacePeers = [2, 3, 4].map((n) => ({ ...seatsMod.seatState(n), connected: true, ackFrame: 0, rttMs: 20 }));
      const paceIters = Math.round(20000 * scale);
      for (let f = 1; f <= paceIters; f++) {
        const now = f * 16.6667;
        for (let i = 0; i < pacePeers.length; i++) {
          const p = pacePeers[i];
          p.ackFrame = f - ((f + i * 3) % 14);
          if ((f & 15) === 0) lobbyMod.observePeerRtt(p, 18 + ((f + i * 29) % 140));
          if ((f & 31) === 0) lobbyMod.observePeerWait(p, i === 0 ? 45 : 250, now);
          if ((f & 7) === 0) lobbyMod.relaxPeerPace(p, f, now, true);
        }
        const blk = lobbyMod.blockingSeat(pacePeers, f, true);
        if (blk !== undefined) h = fnvInt(h, blk);
      }
      const d0 = await lobbyMod.startingDigest(digestA, 0, ['cheat-b', 'cheat-a', 'cheat-a']);
      const d2 = await lobbyMod.startingDigest(digestA, 2, null);
      h = fnvStr(h, d0);
      h = fnvStr(h, d2);

      return { hash: h.toString(16) };
    } finally {
      hostCall?.close();
      guestCall?.close();
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.RTCPeerConnection = prevRTC;
      globalThis.MediaStream = prevMS;
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, writable: true, value: prevMD });
    }
  },

  // 19. 4-seat 60Hz N64 Rumble Pak bridge + preset playback + moment-haptics plugin bridge
  'haptics.rumbleAndPresets.60hz'(scale = 1) {
    let h = fnvInit();
    let nowMs = 0;
    let nextTimer = 1;
    const timers = new Map();
    const setTimer = (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: nowMs + ms, fn });
      return id;
    };
    const clearTimer = (id) => {
      timers.delete(id);
    };
    const flushTimers = (upToMs) => {
      while (true) {
        let dueId = 0;
        let dueAt = upToMs + 1;
        for (const [id, entry] of timers) {
          if (entry.at <= upToMs && (entry.at < dueAt || (entry.at === dueAt && id < dueId))) {
            dueAt = entry.at;
            dueId = id;
          }
        }
        if (dueId === 0) break;
        const entry = timers.get(dueId);
        timers.delete(dueId);
        entry.fn();
      }
    };

    const pads = [0, 1, 2, 3].map((index) => ({
      index,
      id: `SynthPad-${index}`,
      connected: true,
      vibrationActuator: {
        effects: ['dual-rumble'],
        playEffect(_type, params) {
          h = fnvInt(
            h,
            (index << 24) ^
              (params.duration << 12) ^
              Math.round(params.strongMagnitude * 1000) ^
              (Math.round(params.weakMagnitude * 1000) << 16),
          );
        },
        reset() {
          h = fnvInt(h, index + 0x700);
        },
      },
    }));

    const haptics = hapticsMod.createGamepadHaptics({
      getGamepads: () => pads,
      defaultSeats: [0, 1, 2, 3],
      now: () => nowMs,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });
    const bridge = hapticsMod.createRumblePakBridge({
      haptics,
      seats: [0, 1, 2, 3],
      windowSize: 5,
      watchdogMs: 250,
      now: () => nowMs,
      setTimeout: setTimer,
      clearTimeout: clearTimer,
    });

    const bus = pluginsMod.createMomentPlugins({
      matchId: 'synth-haptics-match',
      game: 'synth-arena',
      onHaptic: haptics.handleRequest,
    });
    bus.register(momentHapticsMod.createMomentHapticsPlugin());

    const ticks = Math.round(9000 * scale);
    const presetNames = ['tap', 'moment', 'lead', 'streak', 'hit', 'ko', 'countdown', 'win', 'unlock', 'achievement', 'unknown-cue'];
    const momentKinds = ['tackle', 'touchdown', 'kill', 'lead', 'finish', 'huddle'];
    let seq = 0;

    for (let f = 1; f <= ticks; f++) {
      nowMs = f * 16;
      flushTimers(nowMs);
      const isReplay = (f & 31) === 31;
      const mask = (f % 11 < 7 ? 1 : 0) | ((f >> 1) % 7 < 4 ? 2 : 0) | ((f >> 2) % 5 < 2 ? 4 : 0) | (f % 13 < 3 ? 8 : 0);
      bridge.update(mask, { isReplay, nowMs });

      if ((f & 7) === 0) {
        const preset = hapticsMod.resolveHapticPattern(presetNames[f % presetNames.length]);
        h = fnvInt(h, preset.length ^ preset[0].durationMs);
        haptics.play(presetNames[(f >> 3) % presetNames.length], f & 3);
      }

      if ((f & 15) === 0) {
        seq++;
        const kind = momentKinds[seq % momentKinds.length];
        const event =
          (seq & 3) === 0
            ? { kind: 'custom-hit', by: seq & 3, on: (seq + 1) & 3, n: null, haptic: 'ko' }
            : (seq & 3) === 1
              ? { kind: 'custom-tap', by: seq & 3, on: null, n: null, haptic: { kind: 'tap', target: (seq + 2) & 3 } }
              : (seq & 3) === 2
                ? { kind: 'tackle', by: seq & 3, on: (seq + 1) & 3, n: null, haptic: false }
                : { kind, by: seq & 3, on: (seq + 1) & 3, n: seq };
        bus.receive({ seq, frame: f, roundStart: 1, event }, seq <= 40 ? 'history' : 'live');
      }
    }
    // Advance past remaining delayed pulses and watchdog timeouts so scheduled callbacks run deterministically.
    nowMs += 500;
    flushTimers(nowMs);

    const hs = haptics.stats();
    const bs = bridge.stats();
    h = fnvInt(h, hs.pulsesSent ^ (hs.activeTimers << 8) ^ (bs.pulsesSent << 16) ^ bs.suppressedReplays);
    bus.close();
    bridge.close();
    haptics.close();
    return { hash: h.toString(16), extra: { pulsesSent: hs.pulsesSent, bridgePulses: bs.pulsesSent } };
  },

  // 20. Casual Achievements engine across multi-round live moments + settled match results
  'plugins.achievements.matchAndResults'(scale = 1) {
    let h = fnvInit();
    let unlockCount = 0;
    const plugin = achievementsMod.createCasualAchievementsPlugin({
      onUnlock(u) {
        unlockCount++;
        h = fnvStr(h, u.id);
        h = fnvInt(h, (u.seat ?? 99) ^ u.frame);
      },
    });
    const labels = ['Jo', 'Sam', 'Alex', 'Kai'];
    const actorLabel = (p) => labels[p] ?? null;
    const bus = pluginsMod.createMomentPlugins({
      matchId: 'synth-ach-match',
      game: 'rally-sprint',
      actorLabel,
      onBanner: (r) => {
        h = fnvStr(h, r.text);
      },
      onSound: (r) => {
        h = fnvStr(h, r.cue);
      },
      onHaptic: (r) => {
        h = fnvStr(h, r.kind);
      },
      onClipMark: (r) => {
        h = fnvStr(h, r.text);
      },
    });
    bus.register(plugin);

    const totalMoments = Math.round(12000 * scale);
    const histCutoff = Math.round(400 * scale);
    let roundStart = 10;
    for (let seq = 1; seq <= totalMoments; seq++) {
      if (seq % 120 === 1 && seq > 1) roundStart = seq * 10;
      const inRound = (seq - 1) % 120;
      let event;
      if (inRound < 6) {
        event = { kind: 'kill', by: Math.floor(seq / 120) & 3, on: ((Math.floor(seq / 120) + 1) & 3), n: null };
      } else if (inRound === 40 || inRound === 80) {
        event = { kind: 'lap', by: inRound === 40 ? 0 : 1, on: null, n: inRound === 40 ? 1 : 2 };
      } else if (inRound === 95) {
        event = { kind: 'lead', by: (seq >> 4) & 3, on: ((seq >> 4) + 1) & 3, n: null };
      } else if (inRound === 110) {
        event = { kind: 'finish', by: (seq >> 4) & 3, on: null, n: 1 };
      } else if (inRound === 60) {
        event = { kind: 'ace', by: (seq >> 3) & 3, on: ((seq >> 3) + 1) & 3, n: null };
      } else {
        event = { kind: 'pop', by: seq & 3, on: (seq + 2) & 3, n: seq };
      }
      bus.receive({ seq, frame: roundStart + inRound * 12, roundStart, event }, seq <= histCutoff ? 'history' : 'live');
    }

    const matchCount = Math.round(1200 * scale);
    const timelineComeback = [
      { f: 100, kind: 'lead', by: 1, on: 0, n: null },
      { f: 750, kind: 'lead', by: 0, on: 1, n: null },
      { f: 1000, kind: 'finish', by: 0, on: null, n: 1 },
    ];
    for (let m = 0; m < matchCount; m++) {
      const winner = (m >> 2) & 3;
      const runnerUp = (winner + 1) & 3;
      const margin = (m & 1) === 0 ? 140 : 420;
      const res = {
        game: 'rally-sprint',
        mode: 'versus',
        verified: true,
        players: [
          { port: winner, place: 1, team: null, stats: { finishTimeMs: 60000 } },
          { port: runnerUp, place: 2, team: null, stats: { finishTimeMs: 60000 + margin } },
          { port: (winner + 2) & 3, place: 3, team: null, stats: { finishTimeMs: 63000 } },
          { port: (winner + 3) & 3, place: 4, team: null, stats: { finishTimeMs: 65000 } },
        ],
        winners: [winner],
        summary: 'Synthetic finish',
        timeline: (m & 3) === 0 ? timelineComeback : undefined,
      };
      const unlocked = plugin.evaluateResult(res, { frame: 1000 + m * 60, matchId: `m-${m}`, actorLabel });
      h = fnvInt(h, unlocked.length ^ m);
    }

    h = fnvInt(h, unlockCount ^ plugin.unlocks().length);
    bus.close();
    return { hash: h.toString(16), extra: { unlockCount } };
  },

  // 21. Extension catalog + declarative RAM-patch mod packs validation, lookup, patch merging & room sync
  'plugins.catalogAndModPacks.resolve'(scale = 1) {
    let h = fnvInit();
    const romA = '00000000000000000000000000000000000000000000000000000000000000a1';
    const romB = '00000000000000000000000000000000000000000000000000000000000000b2';
    const rawPacks = [];
    for (let i = 0; i < 12; i++) {
      const patches = [];
      for (let p = 0; p < 8; p++) {
        const addr = 0x000100 + ((i * 4 + p * 2) & 0x3fe);
        patches.push({
          address: (p & 1) === 0 ? addr : modPacksMod.KSEG0_BASE + addr,
          width: (p & 1) === 0 ? 1 : 2,
          value: (p & 1) === 0 ? (i * 17 + p) & 0xff : (i * 257 + p * 13) & 0xffff,
        });
      }
      rawPacks.push({
        meta: {
          id: `mod.synth-${String(12 - i).padStart(2, '0')}`,
          name: `Synth Pack ${i}`,
          summary: `Synthetic RAM patch pack ${i}`,
          type: 'mod-pack',
          scope: i % 3 === 0 ? { kind: 'all' } : { kind: 'games', games: ['synth-racer', 'synth-arena'] },
          defaultEnabled: (i & 1) === 0,
        },
        category: i % 3 === 0 ? 'unlock' : i % 3 === 1 ? 'fix' : 'mutator',
        applyAt: (i & 1) === 0 ? 'boot' : 'every-frame',
        ...(i % 4 === 0 ? { romHashes: [romA] } : {}),
        patches,
      });
    }

    const validatedPacks = rawPacks.map((p) => modPacksMod.validateModPack(p));
    const entries = validatedPacks.map((p) => catalogMod.catalogEntryFromModPack(p));
    for (let i = 0; i < 8; i++) {
      entries.push({
        meta: {
          id: `plugin.synth-${i}`,
          name: `Synth Plugin ${i}`,
          summary: `Presentation plugin ${i}`,
          type: i % 2 === 0 ? 'moment-plugin' : 'result-plugin',
          scope: i % 3 === 0 ? { kind: 'all' } : { kind: 'games', games: ['synth-racer'] },
          defaultEnabled: i < 4,
        },
        authority: i === 7 ? 'host' : 'local',
      });
    }

    const host = catalogMod.createExtensionCatalog(entries);
    const guest = catalogMod.createExtensionCatalog(entries);
    const ctxA = { game: 'synth-racer', romHash: romA.toUpperCase(), role: 'host', matchRunning: false };
    const ctxB = { game: 'synth-racer', romHash: romB, role: 'guest', matchRunning: true };

    const hashPatches = (acc, list) => {
      acc = fnvInt(acc, list.length);
      if (list.length > 0) {
        const first = list[0];
        const mid = list[list.length >> 1];
        const last = list[list.length - 1];
        acc = fnvInt(acc, first.address ^ (first.width << 24) ^ first.value);
        acc = fnvInt(acc, mid.address ^ (mid.width << 24) ^ mid.value);
        acc = fnvInt(acc, last.address ^ (last.width << 24) ^ last.value);
      }
      return acc;
    };

    const iters = Math.round(1500 * scale);
    for (let i = 0; i < iters; i++) {
      const ctx = (i & 3) === 0 ? ctxB : ctxA;
      const view = host.forGame(ctx);
      h = fnvInt(h, view.entries.length ^ (view.activeCount << 6) ^ (view.syncModCount << 12));
      if ((i & 15) === 0) {
        for (let k = 0; k < view.entries.length; k++) {
          const item = view.entries[k];
          h = fnvStr(h, item.meta.id);
          h = fnvInt(h, (item.enabled ? 1 : 0) | (item.locked ? 2 : 0) | (item.source === 'user' ? 4 : 0));
        }
      }

      const mods = host.activeModPacks(ctx);
      const ids = host.activeCheatIds(ctx);
      const bootPatches = host.activeRamPatches(ctx, 'boot');
      const framePatches = host.activeRamPatches(ctx, 'every-frame');
      h = fnvInt(h, mods.length ^ (ids.length << 4));
      if (ids.length > 0) {
        h = fnvStr(h, ids[0]);
        h = fnvStr(h, ids[ids.length - 1]);
      }
      h = hashPatches(h, bootPatches);
      h = hashPatches(h, framePatches);

      const mergedDirect = modPacksMod.collectRamPatches(validatedPacks, (i & 1) === 0 ? 'boot' : 'every-frame');
      const directIds = modPacksMod.activeCheatIds(validatedPacks);
      h = hashPatches(h, mergedDirect);
      h = fnvInt(h, directIds.length);
      if ((i & 31) === 0) {
        for (let k = 0; k < directIds.length; k++) h = fnvStr(h, directIds[k]);
        for (let k = 0; k < mergedDirect.length; k++) {
          const p = mergedDirect[k];
          h = fnvInt(h, p.address ^ (p.width << 24) ^ p.value);
        }
      }

      if ((i & 7) === 0) {
        const targetId = validatedPacks[i % validatedPacks.length].meta.id;
        const setRes = host.setEnabled(targetId, (i & 8) === 0, { role: 'host', matchRunning: false });
        h = fnvInt(h, setRes.ok ? (setRes.changed ? 3 : 2) : 1);
        const snap = host.exportRoomSelection();
        const applied = guest.applyRoomSelection(snap);
        h = fnvInt(h, applied.applied.length ^ (applied.ignored.length << 8));
        for (let k = 0; k < applied.applied.length; k++) h = fnvStr(h, applied.applied[k]);
        const guestIds = guest.activeCheatIds(ctxA);
        for (let k = 0; k < guestIds.length; k++) h = fnvStr(h, guestIds[k]);
        h = hashPatches(h, guest.activeRamPatches(ctxA, 'boot'));
      }
      if ((i & 63) === 63) {
        const valid = modPacksMod.validateModPack(rawPacks[i % rawPacks.length]);
        h = hashPatches(h, valid.patches);
      }
    }
    return { hash: h.toString(16) };
  },
};

  const results = {};
  // Ensure SCENARIO_NAMES stays strictly in sync with defined scenarios.
  const definedNames = Object.keys(scenarios);
  if (definedNames.length !== SCENARIO_NAMES.length || definedNames.some((n, i) => n !== SCENARIO_NAMES[i])) {
    throw new Error('Internal error: SCENARIO_NAMES out of sync with scenarios map');
  }
  const names = requestedNames;

  // PerformanceObserver('gc') delivers entries after setImmediate in Node 22;
  // use setTimeout(0) + startTime window filtering so manual pre/post gc() never
  // leaks into a scenario's GC count.
  const flushGc = () => new Promise((r) => setTimeout(r, 0));

  // Warm up V8 JIT briefly so measurements reflect steady-state execution rather than cold parsing/tier-up.
  for (const name of names) {
    await scenarios[name](0.1);
  }
  if (globalThis.gc) globalThis.gc();
  await flushGc();

  for (const name of names) {
    if (globalThis.gc) globalThis.gc();
    await flushGc();
    gcEntries.length = 0;
    const heapBefore = v8.getHeapStatistics().used_heap_size;
    const cpu0 = process.cpuUsage();
    const t0 = performance.now();
    const out = await scenarios[name](1);
    const t1 = performance.now();
    const cpuDelta = process.cpuUsage(cpu0);
    const ms = t1 - t0;
    const cpuMs = (cpuDelta.user + cpuDelta.system) / 1000;
    const heapAfterBeforeGc = v8.getHeapStatistics().used_heap_size;
    await flushGc();
    const { gcCount: runGcCount, gcMs: runGcMs } = sumGcInWindow(gcEntries, t0, t1);
    if (globalThis.gc) globalThis.gc();
    await flushGc();
    const heapAfterGc = v8.getHeapStatistics().used_heap_size;
    results[name] = {
      ms: +ms.toFixed(3),
      cpuMs: +cpuMs.toFixed(3),
      gcCount: runGcCount,
      gcMs: runGcMs,
      // End-of-run pre-GC heap delta (NOT true in-run peak if minor/major GCs ran during the scenario).
      heapEndDeltaKiB: +((heapAfterBeforeGc - heapBefore) / 1024).toFixed(1),
      heapRetainedDeltaKiB: +((heapAfterGc - heapBefore) / 1024).toFixed(1),
      ...out,
    };
  }

  gcObs.disconnect();

  if (jsonMode) {
    console.log(JSON.stringify({ distDir, node: process.version, results }));
  } else {
    console.log(`Benchmark (${distDir}) Node ${process.version}`);
    for (const [name, r] of Object.entries(results)) {
      const extras = [];
      if (r.tickUs) extras.push(`tick p50=${r.tickUs.p50}µs p95=${r.tickUs.p95}µs p99=${r.tickUs.p99}µs`);
      if (r.pollUs) extras.push(`poll p50=${r.pollUs.p50}µs p95=${r.pollUs.p95}µs earlyP95=${r.earlyPollUs.p95}µs lateP95=${r.latePollUs.p95}µs`);
      if (r.earlyUs && r.lateUs) extras.push(`earlyP95=${r.earlyUs.p95}µs lateP95=${r.lateUs.p95}µs`);
      if (r.rollbackCycleUs) extras.push(`rb p95=${r.rollbackCycleUs.p95}µs`);
      if (r.frameUs) extras.push(`frame p50=${r.frameUs.p50}µs p95=${r.frameUs.p95}µs`);
      if (r.msgUs) extras.push(`msg p95=${r.msgUs.p95}µs`);
      if (r.sampleUs) extras.push(`sample p95=${r.sampleUs.p95}µs`);
      console.log(
        `  ${name.padEnd(34)} ${String(r.ms).padStart(8)} ms | cpu ${String(r.cpuMs).padStart(7)} ms | GC ${String(r.gcCount).padStart(2)} (${String(r.gcMs).padStart(5)}ms) | hash=${r.hash} ${extras.join(' | ')}`,
      );
    }
  }
}

// Deterministic untimed workload oracle for e2e.match4seat60hz.
// Runs outside the timed benchmark loop so validation overhead never pollutes timings,
// while proving that dispatch/collect, non-neutral bot pad placement in seat 4,
// readGrid/pack/unpack, deliverFrames rows, and 8-frame rollback + confirmation
// semantics all genuinely execute and fail closed if meaningful work vanishes.
export async function auditE2eMatch4SeatWorkload(distDir, options = {}) {
  const { frames = 720, fault = null } = options;
  if (!Number.isSafeInteger(frames) || frames < 240 || frames % 240 !== 0) {
    throw new Error(`auditE2eMatch4SeatWorkload requires frames to be a positive multiple of 240, got ${frames}`);
  }
  const absDist = resolve(distDir);
  const importMod = (rel) => import(pathToFileURL(join(absDist, rel)).href);
  const [seatsMod, lobbyMod, eventsMod, botsMod, pluginsMod] = await Promise.all([
    importMod("play/seats.mjs"),
    importMod("play/lobby.mjs"),
    importMod("events.mjs"),
    importMod("bots/index.mjs"),
    importMod("plugins.mjs"),
  ]);

  const ZERO_INPUT = Object.freeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  const padEq = (a, b) =>
    a &&
    b &&
    a.buttons === b.buttons &&
    a.lx === b.lx &&
    a.ly === b.ly &&
    a.cx === b.cx &&
    a.cy === b.cy;
  const packedEq = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, idx) => v === b[idx]);

  const hostHist = seatsMod.inputHistory();
  const deliveredByPeer = new Map();
  const peers = [4, 2, 3].map((n) => {
    const delivered = [];
    deliveredByPeer.set(n, delivered);
    return {
      ...seatsMod.seatState(n),
      connected: true,
      live: true,
      lastPad: 0,
      pad: ZERO_INPUT,
      channel: {
        queued: 1,
        send(msg) {
          if (fault === "drop-delivery" && n === 4 && msg.from === 10) {
            // Silently drop row 10 while still returning true so reader advances past it.
            return true;
          }
          for (let r = 0; r < msg.rows.length; r++) {
            let row = msg.rows[r];
            if (fault === "corrupt-delivery" && n === 4 && msg.from + r === 12) {
              row = row.map((seatPad, idx) =>
                idx === 3 ? [seatPad[0] ^ 1, seatPad[1], seatPad[2]] : seatPad,
              );
            }
            delivered.push({ frameIndex: msg.from + r, head: msg.head, row });
          }
          return true;
        },
      },
      rttMs: 22,
      lead: 2,
    };
  });

  let now = 0;
  const botProvider = botsMod.createBotControllerProvider({ clock: () => now, defaultDeadlineMs: 12 });
  let botHandler;
  const botMem = botsMod.createMemoryEndpoint((m) => botHandler(m), { clone: false });
  botHandler = botsMod.createLanePilotHandler((reply) => botMem.emitMessage(reply), () => {});
  botProvider.assignSeat(3, {
    endpoint: botMem.endpoint,
    observationSchema: botsMod.LANE_PILOT_SCHEMA,
    view: "player",
  });

  const confirmedEvents = [];
  let bannerCount = 0;
  let clipMarkCount = 0;
  let soundCount = 0;
  const bus = pluginsMod.createMomentPlugins({
    matchId: "e2e-match",
    game: "arena",
    actorLabel: (p) => ["P1", "P2", "P3", "Bot4"][p] ?? null,
    onBanner: () => {
      bannerCount++;
    },
    onClipMark: () => {
      clipMarkCount++;
    },
    onSound: () => {
      soundCount++;
    },
  });
  bus.register(pluginsMod.createStreakAnnouncerPlugin());
  for (let i = 1; i <= 3; i++) {
    bus.register({
      id: `e2e-p${i}`,
      onMoment(m, ctx) {
        if (m.seq % (i * 11) === 0) ctx.banner(`${m.kind} #${m.seq}`, "live");
      },
    });
  }

  let kills = 0;
  let leader = 0;
  let observerWatchCalls = 0;
  let watchKillsEmitted = 0;
  const reader = {
    game: "arena",
    signature: [[0x80000000, 0xabcdef01]],
    observe: () => ({ phase: "play" }),
    watch(mem, seen, emit) {
      observerWatchCalls++;
      const k = mem.u32(0x80000010);
      if (k !== (seen.get("k") ?? 0)) {
        seen.set("k", k);
        watchKillsEmitted++;
        emit({ kind: "kill", by: k & 3, on: (k + 1) & 3, n: k });
      }
      const l = mem.u32(0x80000014);
      const pl = seen.get("l");
      if (pl !== undefined && pl !== l) emit({ kind: "lead", by: l, on: pl, n: null });
      seen.set("l", l);
    },
  };
  const journal = eventsMod.confirmedReader(reader, (ev) => {
    confirmedEvents.push(ev);
    bus.receive(ev);
  });
  const read32 = (addr) => {
    if (addr === 0x80000000) return 0xabcdef01;
    if (addr === 0x80000010) return kills;
    if (addr === 0x80000014) return leader;
    return 0;
  };

  let confirmedFrame = 0;
  let stepCalls = 0;
  let nonNeutralBotFrames = 0;
  let rollbackTransitions = 0;
  let padsDigest = fnvInit();
  let deliveredDigest = fnvInit();
  let eventsDigest = fnvInit();
  const expectedPackedRows = [];

  try {
    for (let f = 1; f <= frames; f++) {
      now = f * 16.6667;
      const observation = {
        schema: botsMod.LANE_PILOT_SCHEMA,
        view: "player",
        fields: {
          lateralOffset: Math.sin(f * 0.04) * 0.7,
          headingError: Math.cos(f * 0.03) * 0.2,
          upcomingCurve: Math.sin(f * 0.015) * 0.6,
          speedRatio: 0.75,
          obstacleSide: 0,
          offTrack: false,
        },
      };

      const dRes =
        fault === "drop-dispatch" && f === 10
          ? { ok: false, reason: "injected-drop" }
          : botProvider.dispatch(3, {
              sourceFrame: f,
              targetFrame: f,
              observation,
            });
      if (!dRes.ok) {
        throw new Error(`Bot dispatch failed at frame ${f}: ${dRes.reason ?? "unknown"}`);
      }

      const decision = botProvider.collect(3, f);
      if (decision.source !== "bot" || decision.replayed !== false || decision.generation !== 1) {
        throw new Error(
          `Unexpected bot collect decision at frame ${f}: source=${decision.source} replayed=${decision.replayed} gen=${decision.generation}`,
        );
      }

      const expectedBotPad = botsMod.decideLanePilotPad(observation, botsMod.DEFAULT_CONTROL_LIMITS);
      const botPad = fault === "neutral-bot" ? ZERO_INPUT : decision.pad;
      if (!padEq(botPad, expectedBotPad)) {
        throw new Error(
          `Bot pad mismatch at frame ${f}: got ${JSON.stringify(botPad)} expected ${JSON.stringify(expectedBotPad)}`,
        );
      }
      if (!padEq(botPad, ZERO_INPUT)) nonNeutralBotFrames++;

      const expectedPeerPads = new Map();
      expectedPeerPads.set(4, botPad);
      for (let i = 0; i < peers.length; i++) {
        const p = peers[i];
        if (p.number === 4) {
          p.pad = fault === "wrong-seat" ? ZERO_INPUT : botPad;
          p.lastPad = now;
        } else {
          const rawPad = { buttons: f & 3, lx: ((f + i * 13) % 160) - 80, ly: 0, cx: 0, cy: 0 };
          const packed = seatsMod.pack(rawPad);
          if (!seatsMod.valid(packed)) {
            throw new Error(`Peer ${p.number} packed pad failed valid() at frame ${f}`);
          }
          const unpacked = seatsMod.unpack(packed);
          if (!padEq(unpacked, rawPad)) {
            throw new Error(`Peer ${p.number} pack/unpack round-trip mismatch at frame ${f}`);
          }
          expectedPeerPads.set(p.number, unpacked);
          p.pad = fault === "wrong-seat" && p.number === 2 ? botPad : unpacked;
          p.lastPad = now;
        }
        p.ackFrame = f - 2;
        const cHash = (f * 2654435761) >>> 0;
        p.compare.record(0, f, cHash, false);
        p.compare.record(1, f, cHash, false);
      }

      const local = { buttons: 1, lx: (f % 80) - 40, ly: 0, cx: 0, cy: 0 };
      const pads = seatsMod.readGrid(local, peers, f, now, true);
      if (pads.length !== 4) {
        throw new Error(`readGrid returned ${pads.length} seats at frame ${f}, expected 4`);
      }
      const expectedGrid = [local, expectedPeerPads.get(2), expectedPeerPads.get(3), expectedPeerPads.get(4)];
      for (let s = 0; s < 4; s++) {
        if (!padEq(pads[s], expectedGrid[s])) {
          throw new Error(
            `readGrid seat ${s + 1} mismatch at frame ${f}: got ${JSON.stringify(pads[s])} expected ${JSON.stringify(expectedGrid[s])}`,
          );
        }
      }

      const packedRow = pads.map(seatsMod.pack);
      if (fault === "corrupt-packed" && f === 15) {
        packedRow[3] = [packedRow[3][0] ^ 1, packedRow[3][1], packedRow[3][2]];
      }
      for (let s = 0; s < 4; s++) {
        if (!seatsMod.valid(packedRow[s])) {
          throw new Error(`Packed seat ${s + 1} invalid at frame ${f}`);
        }
        if (!padEq(seatsMod.unpack(packedRow[s]), expectedGrid[s])) {
          throw new Error(`Packed seat ${s + 1} value mismatch at frame ${f}`);
        }
        for (let k = 0; k < packedRow[s].length; k++) {
          padsDigest = fnvInt(padsDigest, packedRow[s][k]);
        }
      }

      expectedPackedRows.push(packedRow);
      hostHist.push(packedRow);
      for (let i = 0; i < peers.length; i++) seatsMod.deliverFrames(peers[i], hostHist);
      hostHist.release(f, peers);
      lobbyMod.blockingSeat(peers, f, true);

      if (f % 80 === 0) kills++;
      if (f % 110 === 0) leader = (leader + 1) & 3;
      journal.step(f, read32);
      stepCalls++;

      const shouldRollback =
        fault === "unreachable-rollback"
          ? f % 240 === 0 && f > confirmedFrame + 8
          : f % 240 === 0 && f >= confirmedFrame + 8;
      if (shouldRollback) {
        const beforeRb = journal.status();
        if (beforeRb.pending !== 1) {
          throw new Error(`Expected 1 pending poll before rollback at frame ${f}, got ${beforeRb.pending}`);
        }
        for (let rf = f - 7; rf <= f; rf++) {
          journal.step(rf, read32);
          stepCalls++;
          if (rf === f - 7) {
            const midRb = journal.status();
            if (midRb.pending !== 0 || midRb.correctedPolls !== beforeRb.correctedPolls + 1) {
              throw new Error(
                `Rollback step ${rf} did not clear pending poll or increment correctedPolls: before=${JSON.stringify(beforeRb)} mid=${JSON.stringify(midRb)}`,
              );
            }
          }
        }
        const afterRb = journal.status();
        if (afterRb.pending !== 1 || afterRb.correctedPolls !== beforeRb.correctedPolls + 1) {
          throw new Error(
            `Replay through frame ${f} did not re-establish pending poll: after=${JSON.stringify(afterRb)}`,
          );
        }
        rollbackTransitions++;
      }

      if (f % 8 === 0 && !(fault === "skip-confirm" && f === frames)) {
        journal.confirm(f);
        confirmedFrame = f;
        const afterConf = journal.status();
        if (afterConf.through !== f || afterConf.pending !== 0) {
          throw new Error(`Confirmation at frame ${f} left unexpected status: ${JSON.stringify(afterConf)}`);
        }
      }
    }

    // Verify bot provider statistics
    const seat3Snap = botProvider.seatInfo(3);
    if (
      seat3Snap.stats.dispatched !== frames ||
      seat3Snap.stats.accepted !== frames ||
      seat3Snap.stats.timeouts !== 0 ||
      seat3Snap.stats.invalidPads !== 0 ||
      seat3Snap.stats.lateReplies !== 0 ||
      seat3Snap.stats.crashes !== 0
    ) {
      throw new Error(`Unexpected bot seat 3 stats: ${JSON.stringify(seat3Snap.stats)}`);
    }
    if (nonNeutralBotFrames === 0) {
      throw new Error("Bot produced zero non-neutral frames");
    }

    // Verify delivered rows for every peer
    const deliveredCounts = {};
    for (const p of peers) {
      const delivered = deliveredByPeer.get(p.number);
      deliveredCounts[p.number] = delivered.length;
      if (p.reader !== frames) {
        throw new Error(`Peer ${p.number} reader=${p.reader}, expected ${frames}`);
      }
      if (delivered.length !== frames) {
        throw new Error(`Peer ${p.number} received ${delivered.length} delivered rows, expected ${frames}`);
      }
      for (let idx = 0; idx < frames; idx++) {
        const item = delivered[idx];
        if (item.frameIndex !== idx) {
          throw new Error(`Peer ${p.number} non-contiguous delivered row at ${idx}: got frameIndex=${item.frameIndex}`);
        }
        const expectedRow = expectedPackedRows[idx];
        if (item.row.length !== 4) {
          throw new Error(`Peer ${p.number} row ${idx} has ${item.row.length} seats, expected 4`);
        }
        for (let s = 0; s < 4; s++) {
          if (!packedEq(item.row[s], expectedRow[s])) {
            throw new Error(`Peer ${p.number} row ${idx} seat ${s + 1} mismatch`);
          }
          for (let k = 0; k < item.row[s].length; k++) {
            deliveredDigest = fnvInt(deliveredDigest, item.row[s][k]);
          }
        }
      }
    }

    // Verify journal rollbacks, step counts, observer polls, and confirmed events
    const expectedRollbacks = Math.floor(frames / 240);
    const readerStatus = journal.status();
    if (readerStatus.through !== frames || readerStatus.pending !== 0 || !readerStatus.armed) {
      throw new Error(`Unexpected final readerStatus: ${JSON.stringify(readerStatus)}`);
    }
    if (readerStatus.correctedPolls !== expectedRollbacks || rollbackTransitions !== expectedRollbacks) {
      throw new Error(
        `Rollback count mismatch: correctedPolls=${readerStatus.correctedPolls}, transitions=${rollbackTransitions}, expected=${expectedRollbacks}`,
      );
    }
    const expectedSteps = frames + expectedRollbacks * 8;
    if (stepCalls !== expectedSteps) {
      throw new Error(`Step count mismatch: got ${stepCalls}, expected ${expectedSteps}`);
    }
    const expectedPolls = Math.floor(frames / 8) + expectedRollbacks;
    if (observerWatchCalls !== expectedPolls) {
      throw new Error(`Observer watch poll count mismatch: got ${observerWatchCalls}, expected ${expectedPolls}`);
    }
    const expectedWatchKills = Math.floor(frames / 80) + expectedRollbacks;
    if (watchKillsEmitted !== expectedWatchKills) {
      throw new Error(
        `Observer watch kill re-emission count mismatch: got ${watchKillsEmitted}, expected ${expectedWatchKills}`,
      );
    }

    // Verify confirmed moments: exact count, monotonic seq, no duplicates from rollbacks
    const expectedEventsCount = Math.min(240, Math.floor(frames / 80) + Math.floor(frames / 110));
    if (confirmedEvents.length !== expectedEventsCount) {
      throw new Error(
        `Confirmed event count mismatch: got ${confirmedEvents.length}, expected ${expectedEventsCount}`,
      );
    }
    for (let i = 0; i < confirmedEvents.length; i++) {
      const ev = confirmedEvents[i];
      if (ev.seq !== i + 1) {
        throw new Error(`Non-monotonic confirmed event seq at index ${i}: got ${ev.seq}`);
      }
      eventsDigest = fnvInt(eventsDigest, ev.seq);
      eventsDigest = fnvInt(eventsDigest, ev.frame);
      eventsDigest = fnvStr(eventsDigest, ev.event.kind);
      eventsDigest = fnvInt(eventsDigest, ev.event.by ?? -1);
      eventsDigest = fnvInt(eventsDigest, ev.event.on ?? -1);
      eventsDigest = fnvInt(eventsDigest, ev.event.n ?? -1);
    }

    const busStats = bus.stats();
    if (busStats.delivered !== confirmedEvents.length || busStats.faults !== 0 || busStats.actions <= 0) {
      throw new Error(`Unexpected plugin bus stats: ${JSON.stringify(busStats)}`);
    }

    return {
      frames,
      stepCalls,
      observerWatchCalls,
      watchKillsEmitted,
      rollbackTransitions,
      nonNeutralBotFrames,
      deliveredCounts,
      readerStatus,
      confirmedEventCount: confirmedEvents.length,
      busStats,
      bannerCount,
      clipMarkCount,
      soundCount,
      padsDigest: padsDigest.toString(16),
      deliveredDigest: deliveredDigest.toString(16),
      eventsDigest: eventsDigest.toString(16),
    };
  } finally {
    bus.close();
    await botProvider.close();
  }
}

// Explicit trusted baseline dist resolver for differential checks.
// Returns null when envValue is undefined (no ambient /tmp fallback).
// Fails closed with a clear error when explicitly configured but empty, missing, or incomplete.
export function resolveBaselineDist(envValue) {
  if (envValue === undefined) return null;
  if (typeof envValue !== "string" || envValue.trim().length === 0) {
    throw new Error(
      "LC_BENCH_BASELINE_DIST is set but empty; unset it for standalone mode or pass a valid dist directory",
    );
  }
  const dir = resolve(envValue);
  if (!existsSync(dir)) {
    throw new Error(`LC_BENCH_BASELINE_DIST="${envValue}" does not exist (resolved: ${dir})`);
  }
  const required = ["events.mjs", "netplay.mjs", "play/seats.mjs", "play/lobby.mjs", "bots/index.mjs", "plugins.mjs"];
  for (const rel of required) {
    if (!existsSync(join(dir, rel))) {
      throw new Error(`LC_BENCH_BASELINE_DIST="${envValue}" is missing required module "${rel}"`);
    }
  }
  return dir;
}

// Deterministic untimed public-API oracle distinguishing:
// (A) connected stalled-sender backpressure catch-up (what netplay.inputHistory.catchup models),
// (B) disconnect followed by history release + stale cursor (fails closed via slice throw),
// (C) disconnect followed by resetSeat + valid checkpoint rejoin (contiguous delivery, zero stale seat state, peer isolation).
export async function auditNetplayRecoveryContract(distDir) {
  const absDist = resolve(distDir);
  const netplay = await import(pathToFileURL(join(absDist, "netplay.mjs")).href);
  const { inputHistory, seatState, resetSeat, deliverFrames, readGrid } = netplay;
  const ZERO = Object.freeze({ buttons: 0, lx: 0, ly: 0, cx: 0, cy: 0 });
  const rowFor = (f) => [f, f & 0xff, ((f * 7) % 160) - 80];
  const rowEq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);

  const attachRecorder = (peer, allowFn = () => true) => {
    const received = [];
    peer.channel = {
      queued: 0,
      send(msg) {
        if (!allowFn(msg)) return false;
        for (let i = 0; i < msg.rows.length; i++) {
          received.push({ frame: msg.from + i, head: msg.head, row: msg.rows[i] });
        }
        return true;
      },
    };
    return received;
  };

  const verifyContiguous = (label, received, startFrame, count) => {
    if (received.length !== count) {
      throw new Error(`${label}: received ${received.length} rows, expected ${count}`);
    }
    let digest = fnvInit();
    for (let i = 0; i < count; i++) {
      const expectedFrame = startFrame + i;
      const item = received[i];
      if (item.frame !== expectedFrame) {
        throw new Error(`${label}: gap/order mismatch at index ${i}, got frame ${item.frame}, expected ${expectedFrame}`);
      }
      const expectedRow = rowFor(expectedFrame);
      if (!rowEq(item.row, expectedRow)) {
        throw new Error(`${label}: row payload mismatch at frame ${expectedFrame}`);
      }
      for (let k = 0; k < item.row.length; k++) digest = fnvInt(digest, item.row[k]);
    }
    return digest.toString(16);
  };

  // --- Regime A: Connected backpressure (stalled sender drain + peer isolation) ---
  const histA = inputHistory();
  const fastA = { ...seatState(2), connected: true };
  const slowA = { ...seatState(3), connected: true };
  const steadyA = { ...seatState(4), connected: true };
  const peersA = [fastA, slowA, steadyA];
  const rxFastA = attachRecorder(fastA);
  let slowAAllowed = 0;
  const rxSlowA = attachRecorder(slowA, () => {
    if (slowAAllowed <= 0) return false;
    slowAAllowed--;
    return true;
  });
  const rxSteadyA = attachRecorder(steadyA);

  for (let f = 0; f < 250; f++) {
    histA.push(rowFor(f));
    for (const p of peersA) deliverFrames(p, histA);
    histA.release(f + 1, peersA);
  }
  const backpressurePinnedFirst = histA.first;
  const backpressureRetained = histA.retained;
  if (backpressurePinnedFirst !== 0 || backpressureRetained !== 250) {
    throw new Error(`Regime A: connected stalled peer failed to pin history (first=${histA.first}, retained=${histA.retained})`);
  }
  if (fastA.reader !== 250 || steadyA.reader !== 250 || slowA.reader !== 0) {
    throw new Error(`Regime A: unexpected readers during stall fast=${fastA.reader} steady=${steadyA.reader} slow=${slowA.reader}`);
  }
  // Drain 1 batch (up to 100 rows) per tick while host keeps advancing 10 frames (crossing the 60-frame release threshold at 260).
  for (let f = 250; f < 260; f++) {
    histA.push(rowFor(f));
    deliverFrames(fastA, histA);
    deliverFrames(steadyA, histA);
    slowAAllowed = 1;
    deliverFrames(slowA, histA);
    histA.release(f + 1, peersA);
  }
  if (histA.first !== 260 || histA.retained !== 0) {
    throw new Error(`Regime A: history failed to release after catch-up (first=${histA.first}, retained=${histA.retained})`);
  }
  const digestFastA = verifyContiguous("Regime A fast", rxFastA, 0, 260);
  const digestSlowA = verifyContiguous("Regime A slow", rxSlowA, 0, 260);
  const digestSteadyA = verifyContiguous("Regime A steady", rxSteadyA, 0, 260);
  if (digestFastA !== digestSlowA || digestFastA !== digestSteadyA) {
    throw new Error("Regime A: peer digests diverged");
  }

  // --- Regimes B & C: Disconnect -> release drops offline cursor -> stale cursor throws -> valid checkpoint rejoin ---
  const histBC = inputHistory();
  const fastBC = { ...seatState(2), connected: true };
  const slowBC = { ...seatState(3), connected: true };
  const rejoiner = { ...seatState(4), connected: true };
  const peersBC = [fastBC, slowBC, rejoiner];
  const rxFastBC = attachRecorder(fastBC);
  let slowBCStalled = false;
  const rxSlowBC = attachRecorder(slowBC, () => !slowBCStalled);
  let rejoinerStalled = false;
  let rxRejoinerPre = attachRecorder(rejoiner, () => !rejoinerStalled);

  // Frames 0..99: all 3 connected and receiving normally.
  for (let f = 0; f < 100; f++) {
    histBC.push(rowFor(f));
    for (const p of peersBC) deliverFrames(p, histBC);
    histBC.release(f + 1, peersBC);
  }

  // Poison rejoiner with rich non-default seat state before disconnect.
  const poisonSeat = (peer) => {
    peer.live = true;
    peer.joining = true;
    peer.pad = { buttons: 7, lx: 42, ly: -19, cx: 12, cy: -8 };
    peer.latchedButtons = 4;
    peer.lastPad = 1500;
    peer.ackFrame = 95;
    peer.activeTicks = 88;
    peer.stale = 5;
    peer.rttMs = 95;
    peer.rttEnvelope = 120;
    peer.lead = 4;
    peer.hz = 60;
    peer.wasm = 2;
    peer.jitterExtra = 3;
    peer.lastWaitAt = 1400;
    peer.lastJitterBumpAt = 1300;
    peer.calmSince = 1100;
    peer.compare.record(0, 50, "host-hash", false);
    peer.compare.record(1, 50, "stale-mismatch", false);
  };
  poisonSeat(rejoiner);

  // Frame 100: rejoiner disconnects; slowBC has transient backpressure during 100..119 then recovers.
  rejoiner.connected = false;
  for (let f = 100; f < 220; f++) {
    slowBCStalled = f < 120;
    histBC.push(rowFor(f));
    for (const p of peersBC) deliverFrames(p, histBC);
    histBC.release(f + 1, peersBC);
  }
  slowBCStalled = false;
  const firstAfterDisconnect = histBC.first;
  if (firstAfterDisconnect <= rejoiner.reader) {
    throw new Error(
      `Regime B: expected release() to advance past disconnected reader (${rejoiner.reader}), got first=${firstAfterDisconnect}`,
    );
  }

  // Regime B1: Naive reconnect flipping connected=true with stale reader=100 (< first) MUST throw.
  rejoiner.connected = true;
  let staleOldCursorError = null;
  try {
    deliverFrames(rejoiner, histBC);
  } catch (err) {
    staleOldCursorError = err instanceof Error ? err.message : String(err);
  }
  if (!staleOldCursorError || !/behind retained history/.test(staleOldCursorError)) {
    throw new Error(`Regime B1: expected stale old cursor to throw behind retained history, got: ${staleOldCursorError}`);
  }

  // Regime B2: resetSeat(rejoiner, true, sigs) sets reader=0 (< first) — delivering without setting checkpoint MUST also throw.
  const sigs = new Map([[250, [250, "ckpt-250-ram", true]]]);
  resetSeat(rejoiner, true, sigs);
  let staleResetCursorError = null;
  try {
    deliverFrames(rejoiner, histBC);
  } catch (err) {
    staleResetCursorError = err instanceof Error ? err.message : String(err);
  }
  if (!staleResetCursorError || !/behind retained history/.test(staleResetCursorError)) {
    throw new Error(`Regime B2: expected un-advanced resetSeat cursor to throw behind retained history, got: ${staleResetCursorError}`);
  }
  rejoiner.connected = false;

  // Regime C: Host advances 220..269; release() advances histBC.first to 241 (60-frame cadence).
  // Host captures a checkpoint at frame 250 (inside retained [241, 270]) and rejoins seat 4 cleanly.
  for (let f = 220; f < 270; f++) {
    histBC.push(rowFor(f));
    for (const p of peersBC) deliverFrames(p, histBC);
    histBC.release(f + 1, peersBC);
  }
  const checkpointFrame = 250;
  if (checkpointFrame < histBC.first || checkpointFrame > histBC.length) {
    throw new Error(`Regime C: checkpoint ${checkpointFrame} outside retained [${histBC.first}, ${histBC.length}]`);
  }

  // Re-poison seat 4, then perform supported checkpoint rejoin: resetSeat + advance reader/ackFrame to checkpointFrame.
  poisonSeat(rejoiner);
  resetSeat(rejoiner, true, sigs);

  // Verify ZERO stale seat state survived resetSeat.
  const staleProps = {
    number: rejoiner.number,
    connected: rejoiner.connected,
    live: rejoiner.live,
    joining: rejoiner.joining,
    reader: rejoiner.reader,
    ackFrame: rejoiner.ackFrame,
    latchedButtons: rejoiner.latchedButtons,
    lastPad: rejoiner.lastPad,
    activeTicks: rejoiner.activeTicks,
    stale: rejoiner.stale,
    jitterExtra: rejoiner.jitterExtra,
    rttMs: rejoiner.rttMs,
    rttEnvelope: rejoiner.rttEnvelope,
    lead: rejoiner.lead,
    hz: rejoiner.hz,
    wasm: rejoiner.wasm,
    lastWaitAt: rejoiner.lastWaitAt,
    lastJitterBumpAt: rejoiner.lastJitterBumpAt,
    calmSince: rejoiner.calmSince,
  };
  if (
    staleProps.number !== 4 ||
    staleProps.connected !== true ||
    staleProps.live !== false ||
    staleProps.joining !== false ||
    staleProps.reader !== 0 ||
    staleProps.ackFrame !== 0 ||
    staleProps.latchedButtons !== 0 ||
    staleProps.lastPad !== -Infinity ||
    staleProps.activeTicks !== 0 ||
    staleProps.stale !== 0 ||
    staleProps.jitterExtra !== 0 ||
    staleProps.rttMs !== undefined ||
    staleProps.rttEnvelope !== undefined ||
    staleProps.lead !== undefined ||
    staleProps.hz !== undefined ||
    staleProps.wasm !== undefined ||
    staleProps.lastWaitAt !== undefined ||
    staleProps.lastJitterBumpAt !== undefined ||
    staleProps.calmSince !== undefined ||
    rejoiner.pad.buttons !== 0 ||
    rejoiner.pad.lx !== 0 ||
    rejoiner.pad.ly !== 0 ||
    rejoiner.pad.cx !== 0 ||
    rejoiner.pad.cy !== 0
  ) {
    throw new Error(`Regime C: stale seat state survived resetSeat: ${JSON.stringify(staleProps)}`);
  }
  const cBefore = rejoiner.compare.counts;
  if (cBefore.compared !== 0 || cBefore.mismatches !== 0 || cBefore.firstMismatch !== undefined || cBefore.fullChecks !== 0) {
    throw new Error(`Regime C: stale compare counts survived resetSeat: ${JSON.stringify(cBefore)}`);
  }
  // Verify reseeded host checkpoint signature matches cleanly without stale mismatch.
  rejoiner.compare.record(1, 250, "ckpt-250-ram", true);
  const cAfter = rejoiner.compare.counts;
  if (cAfter.fullChecks !== 1 || cAfter.fullMismatch !== 0 || cAfter.mismatches !== 0) {
    throw new Error(`Regime C: reseeded checkpoint signature failed: ${JSON.stringify(cAfter)}`);
  }
  // Verify readGrid with practice=false yields ZERO for reset non-live seat (never pre-disconnect pad/latchedButtons).
  const gridAfterReset = readGrid(ZERO, peersBC, 270, 2000, false);
  if (gridAfterReset[3].buttons !== 0 || gridAfterReset[3].lx !== 0 || gridAfterReset[3].ly !== 0) {
    throw new Error(`Regime C: readGrid leaked stale pad for reset seat: ${JSON.stringify(gridAfterReset[3])}`);
  }

  // Advance cursor to checkpointFrame and attach fresh post-rejoin channel recorder.
  rejoiner.reader = checkpointFrame;
  rejoiner.ackFrame = checkpointFrame;
  const rxRejoinerPost = attachRecorder(rejoiner, () => !rejoinerStalled);

  // Frames 270..349: rejoiner stalls for 2 ticks while catching up; slowBC stalls during 270..309; fastBC stays uninterrupted.
  for (let f = 270; f < 350; f++) {
    rejoinerStalled = f < 272;
    slowBCStalled = f >= 270 && f < 310;
    histBC.push(rowFor(f));
    for (const p of peersBC) deliverFrames(p, histBC);
    histBC.release(f + 1, peersBC);
    if (rejoinerStalled && histBC.first > checkpointFrame) {
      throw new Error(`Regime C: release() dropped checkpoint frames while rejoiner was connected (first=${histBC.first})`);
    }
    if (slowBCStalled && histBC.first > slowBC.reader) {
      throw new Error(`Regime C: release() dropped frames ahead of backpressured slow peer (first=${histBC.first}, slow=${slowBC.reader})`);
    }
  }
  // Final drain tick to ensure all peers catch up to 350.
  rejoinerStalled = false;
  slowBCStalled = false;
  for (const p of peersBC) deliverFrames(p, histBC);
  histBC.release(350, peersBC);

  const digestFastBC = verifyContiguous("Regime BC fast", rxFastBC, 0, 350);
  const digestSlowBC = verifyContiguous("Regime BC slow", rxSlowBC, 0, 350);
  const digestRejoinPre = verifyContiguous("Regime BC rejoiner pre-disconnect", rxRejoinerPre, 0, 100);
  const digestRejoinPost = verifyContiguous("Regime BC rejoiner post-checkpoint", rxRejoinerPost, checkpointFrame, 350 - checkpointFrame);
  if (digestFastBC !== digestSlowBC) {
    throw new Error("Regime BC: fast and slow peer digests diverged");
  }

  return {
    backpressurePinnedFirst,
    backpressureRetained,
    firstAfterDisconnect,
    staleOldCursorError,
    staleResetCursorError,
    checkpointFrame,
    finalFirst: histBC.first,
    finalRetained: histBC.retained,
    finalReaders: { fast: fastBC.reader, slow: slowBC.reader, rejoiner: rejoiner.reader },
    compareAfterReseed: { ...cAfter },
    digestFastA,
    digestFastBC,
    digestRejoinPre,
    digestRejoinPost,
  };
}

if (isMain && process.argv[2] !== "--compare") {
  await runSingleBench();
}
