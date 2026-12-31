// Camera work is expendable. This module owns no emulator, microphone or clip controls.
export const cameraConstraints = {
  width: { ideal: 240 },
  height: { ideal: 180 },
  frameRate: { ideal: 10 },
  facingMode: 'user',
};
export function validCallSdp(sdp, maxSdp = 32768) {
  if (typeof sdp !== 'string' || sdp.length > maxSdp || !sdp.startsWith('v=0')) return false;
  let hasAudio = false;
  let hasVideo = false;
  const len = sdp.length;
  let pos = 0;
  while (pos < len) {
    if (sdp.charCodeAt(pos) === 109 && sdp.charCodeAt(pos + 1) === 61) {
      // Line starts with 'm=': only 'm=audio' or 'm=video' terminated by ASCII space (0x20) or EOL/EOF.
      if (pos + 7 > len) return false;
      const end = pos + 7;
      if (end < len) {
        const delim = sdp.charCodeAt(end);
        if (delim !== 32 && delim !== 10 && delim !== 13 && delim !== 0x2028 && delim !== 0x2029) {
          return false;
        }
      }
      if (sdp.startsWith('m=audio', pos)) {
        if (hasAudio) return false;
        hasAudio = true;
      } else if (sdp.startsWith('m=video', pos)) {
        if (hasVideo) return false;
        hasVideo = true;
      } else {
        return false;
      }
      pos = end;
    }
    while (pos < len) {
      const ch = sdp.charCodeAt(pos);
      if (ch === 10) {
        pos++;
        break;
      }
      if (ch === 13) {
        pos += sdp.charCodeAt(pos + 1) === 10 ? 2 : 1;
        break;
      }
      if (ch === 0x2028 || ch === 0x2029) {
        pos++;
        break;
      }
      pos++;
    }
  }
  return hasAudio;
}
export async function captureMedia(constraints) {
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    const name = error?.name;
    if (name === 'OverconstrainedError' || name === 'AbortError') {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      } catch (retryError) {
        error = retryError;
      }
    }
    const retryName = error?.name;
    const cameraBroken =
      retryName === 'NotReadableError' ||
      retryName === 'NotFoundError' ||
      retryName === 'OverconstrainedError' ||
      retryName === 'AbortError';
    if (cameraBroken && constraints?.video && constraints?.audio) {
      return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    throw error;
  }
}
export function captureErrorMessage(error) {
  const name = error?.name;
  if (name && name !== 'Error') console.warn('[call] media capture failed:', name);
  if (name === 'NotReadableError' || name === 'AbortError')
    return 'Camera or microphone is in use or unavailable (' + name + '). Close other apps using it or restart your browser.';
  if (name === 'NotFoundError') return 'No camera or microphone found on this device.';
  if (name === 'NotAllowedError') return 'Camera or microphone permission was denied. Allow access and join again.';
  return 'Check camera and microphone access, then join again.';
}
const tiers = [
  { fps: 10, height: 180, kbps: 100 },
  { fps: 7, height: 144, kbps: 70 },
  { fps: 5, height: 90, kbps: 45 },
  { fps: 3, height: 72, kbps: 25 },
];
export const validTier = (n) => Number.isInteger(n) && n >= 0 && n < tiers.length;

// Sample local work, not room speed alone. A guest waiting for inputs or a
// host pacing a slow peer can be below 60 Hz with a completely idle CPU.
export function videoBudget(change, { maxTier = tiers.length - 1, floorTier = 0 } = {}) {
  const ceiling = validTier(maxTier) ? maxTier : tiers.length - 1;
  const floor = validTier(floorTier) ? Math.min(floorTier, ceiling) : 0;
  let tier = floor,
    busy = 0,
    severeBusy = 0,
    easy = 0,
    drops = 0,
    transitions = 0;
  return {
    observe(s, elapsed) {
      const skipped = s.clipActive && s.clipDropped > drops;
      drops = s.clipDropped ?? 0;
      if (s.phase !== 'play' || s.hidden || !(s.steps >= 3) || !(elapsed >= 650 && elapsed <= 1800)) {
        busy = severeBusy = easy = 0;
        return;
      }
      const pressure =
        s.p95 >= 14 || s.overBudget >= 3 || s.p50 >= 13 || (s.backlog >= 4 && s.p50 >= 10) || (skipped && s.gap >= 35);
      const severe = s.p95 >= 17.5 || s.overBudget >= 4 || (s.backlog >= 5 && s.p50 >= 12);
      const spare = s.p95 < 11.5 && !s.overBudget && s.gap < 35 && !skipped && !(s.backlog >= 3);
      busy = pressure ? busy + elapsed : 0;
      severeBusy = severe ? severeBusy + elapsed : 0;
      if (pressure) easy = 0;
      else if (spare) easy += elapsed;
      const standardMax = Math.min(2, ceiling);
      const recoverMs = tier > 2 ? 10000 : 14500;
      let next = tier;
      if (tier < standardMax && busy >= 2500) next = tier + 1;
      else if (tier >= 2 && tier < ceiling && severeBusy >= 4000) next = tier + 1;
      else if (tier > floor && easy >= recoverMs) next = tier - 1;
      if (next === tier) return;
      tier = next;
      transitions++;
      easy = busy = severeBusy = 0;
      change(tier);
    },
    get tier() {
      return tier;
    },
    get changes() {
      return transitions;
    },
    get targetFps() {
      return tiers[tier].fps;
    },
    stats: () => ({ callTier: tier, callChanges: transitions, callTargetFps: tiers[tier].fps }),
  };
}

// Keep just the newest pending setting. Browsers can reject overlapping
// setParameters calls or applyConstraints on a stopped camera.
function serialized(apply, failed) {
  let pending,
    running = false;
  return async function set(value) {
    pending = value;
    if (running) return;
    running = true;
    while (pending !== undefined) {
      const next = pending;
      pending = undefined;
      try {
        await apply(next);
      } catch {
        failed();
      }
    }
    running = false;
  };
}

function processOutboundLink(link, row, rttMs) {
  const ts = row.timestamp;
  if (link._hasPrev) {
    const seconds = (ts - link._prevTs) / 1000;
    if (seconds > 0 && seconds < 5) {
      const fps = (row.framesEncoded - link._prevFrames) / seconds;
      link.fps = Number.isFinite(fps) ? fps : -1;
      link.excess = fps > tiers[link._target].fps + 1.5 ? link.excess + 1 : 0;
      const kbps = ((row.bytesSent - link._prevBytes) * 0.008) / seconds;
      link.kbps = Number.isFinite(kbps) ? kbps : -1;
      const elapsed = seconds * 1000;
      const bwLimited = row.qualityLimitationReason === 'bandwidth';
      const hasRtt = typeof rttMs === 'number' && Number.isFinite(rttMs);
      const congested = bwLimited || (hasRtt && rttMs >= 120);
      const severeCongested = (bwLimited && link.netTier >= 2) || (hasRtt && rttMs >= 200);
      const clear = !bwLimited && (!hasRtt || rttMs < 85);
      link.netBusy = congested ? link.netBusy + elapsed : 0;
      link.netSevere = severeCongested ? link.netSevere + elapsed : 0;
      if (congested) link.netEasy = 0;
      else if (clear) link.netEasy += elapsed;
      let nextNet = link.netTier;
      if (link.netTier < 2 && link.netBusy >= 2800) nextNet = link.netTier + 1;
      else if (link.netTier === 2 && link.netSevere >= 4800) nextNet = 3;
      else if (link.netTier > 0 && link.netEasy >= 9500) nextNet = link.netTier - 1;
      if (nextNet !== link.netTier) {
        link.netTier = nextNet;
        link.netBusy = link.netSevere = link.netEasy = 0;
        link.update();
      }
    }
  }
  const fh = row.frameHeight;
  link.height = typeof fh === 'number' && Number.isFinite(fh) ? fh : -1;
  link._hasPrev = Number.isFinite(ts);
  link._prevTs = link._hasPrev ? ts : 0;
  link._prevFrames = row.framesEncoded ?? 0;
  link._prevBytes = row.bytesSent ?? 0;
}

const linkApplies = new WeakMap();

class CameraLink {
  constructor(ctrl, request, initial) {
    this._ctrl = ctrl;
    this._remote = validTier(initial) ? initial : 0;
    this._target = -1;
    this._hasPrev = false;
    this._prevTs = 0;
    this._prevFrames = 0;
    this._prevBytes = 0;
    this.active = true;
    this.request = request;
    this.netTier = 0;
    this.netBusy = 0;
    this.netSevere = 0;
    this.netEasy = 0;
    this.excess = 0;
    this.basic = false;
    this.fps = -1;
    this.kbps = -1;
    this.height = -1;
  }

  get target() {
    return this._target < 0 ? undefined : this._target;
  }

  update() {
    const local = this._ctrl.local;
    const remote = this._remote;
    const net = this.netTier;
    const next = local > remote ? (local > net ? local : net) : remote > net ? remote : net;
    if (this._target === next) return;
    this._target = next;
    this.excess = 0;
    const apply = linkApplies.get(this);
    if (apply) void apply(next);
  }

  limit(level) {
    if (!validTier(level) || !this.active) return;
    this._remote = level;
    this.update();
  }

  observeParsed(rttMs, outbound, extraOutbound) {
    this.fps = -1;
    this.kbps = -1;
    this.height = -1;
    if (extraOutbound !== null) {
      for (let i = 0; i < extraOutbound.length; i++) {
        processOutboundLink(this, extraOutbound[i], rttMs);
      }
    } else if (outbound !== null) {
      processOutboundLink(this, outbound, rttMs);
    }
  }

  observe(report) {
    this.fps = -1;
    this.kbps = -1;
    this.height = -1;
    let selectedId;
    let selectedRtt;
    let fallbackRtt;
    let outbound = null;
    let extraOutbound = null;
    const hasGet = typeof report.get === 'function';
    for (const row of report.values()) {
      const type = row.type;
      if (type === 'outbound-rtp') {
        if (row.kind === 'video') {
          if (outbound === null) outbound = row;
          else {
            if (extraOutbound === null) extraOutbound = [outbound];
            extraOutbound.push(row);
          }
        }
        continue;
      }
      if (selectedRtt !== undefined) continue;
      if (type === 'transport') {
        if (selectedId === undefined && row.selectedCandidatePairId) {
          selectedId = row.selectedCandidatePairId;
          if (hasGet) {
            const pair = report.get(selectedId);
            if (pair && Number.isFinite(pair.currentRoundTripTime)) {
              selectedRtt = pair.currentRoundTripTime * 1000;
            }
          }
        }
      } else if (type === 'candidate-pair') {
        if (Number.isFinite(row.currentRoundTripTime)) {
          if (selectedId && row.id === selectedId) {
            selectedRtt = row.currentRoundTripTime * 1000;
          } else if (row.state === 'succeeded' && (row.nominated || row.selected)) {
            fallbackRtt = row.currentRoundTripTime * 1000;
          }
        }
      }
    }
    if (selectedId !== undefined && selectedRtt === undefined && !hasGet) {
      for (const row of report.values()) {
        if (row.type === 'candidate-pair' && row.id === selectedId && Number.isFinite(row.currentRoundTripTime)) {
          selectedRtt = row.currentRoundTripTime * 1000;
          break;
        }
      }
    }
    const rttMs = selectedRtt !== undefined ? selectedRtt : fallbackRtt;
    if (extraOutbound !== null) {
      for (let i = 0; i < extraOutbound.length; i++) {
        processOutboundLink(this, extraOutbound[i], rttMs);
      }
    } else if (outbound !== null) {
      processOutboundLink(this, outbound, rttMs);
    }
  }

  close() {
    if (!this.active) return;
    this.active = false;
    const list = this._ctrl.linkList;
    const idx = list.indexOf(this);
    if (idx !== -1) list.splice(idx, 1);
  }
}

// Keep one inert warmed instance alive at module scope (active=false, zero runtime branches)
// so V8 retains CameraLink's Double-field hidden class across major GCs.
const _cameraLinkWarm = new CameraLink({ local: 0, changes: 0, errors: 0, linkList: [] }, () => {}, 0);
_cameraLinkWarm.active = false;
_cameraLinkWarm.fps = 0.5;
_cameraLinkWarm.kbps = 0.5;
_cameraLinkWarm.netBusy = 0.5;
_cameraLinkWarm.netSevere = 0.5;
_cameraLinkWarm.netEasy = 0.5;
_cameraLinkWarm._prevTs = 0.5;

export function cameraControl(track, group = false, { floorTier = 0 } = {}) {
  // Retain the pre-warmed hidden-class anchor via factory closure (zero hot-path branches).
  if (_cameraLinkWarm.active) return null;
  const ctrl = {
    local: validTier(floorTier) ? floorTier : 0,
    changes: 0,
    errors: 0,
    linkList: [],
  };
  const failed = () => ctrl.errors++;
  const capture = serialized(async (tier) => {
    if (!track.applyConstraints || track.readyState === 'ended') return;
    const fps = tiers[tier].fps;
    const constraints = { ...track.getConstraints?.(), frameRate: { ideal: fps } };
    if (tier) {
      try {
        await track.applyConstraints({ ...constraints, frameRate: { ideal: fps, max: fps } });
        return;
      } catch {
        // Fixed-rate cameras may only accept an ideal frame rate.
        if (track.readyState === 'ended') return;
      }
    }
    await track.applyConstraints(constraints);
  }, failed);
  if (ctrl.local) void capture(ctrl.local);
  const policy = videoBudget(
    (tier) => {
      ctrl.local = tier;
      ctrl.changes++;
      void capture(tier);
      const linkList = ctrl.linkList;
      const len = linkList.length;
      if (len === 1) {
        const link = linkList[0];
        link.update();
        link.request(tier);
      } else if (len > 1) {
        const snapshot = linkList.slice();
        for (let i = 0; i < snapshot.length; i++) {
          const link = snapshot[i];
          if (!link.active) continue;
          link.update();
          link.request(tier);
        }
      }
    },
    { floorTier: ctrl.local },
  );
  function attach(sender, request, initial = 0) {
    const link = new CameraLink(ctrl, request, initial);
    const apply = serialized(async (level) => {
      if (!link.active) return;
      const { height, fps, kbps } = tiers[level];
      const cap = { maxBitrate: (!group && !level ? 150 : kbps) * 1000, maxFramerate: fps };
      const set = async (extra) => {
        const params = sender.getParameters();
        Object.assign(params.encodings[0], cap, extra);
        await sender.setParameters(params);
      };
      try {
        const actual = track.getSettings?.().height || 180;
        await set({
          scaleResolutionDownBy: Math.max(1, actual / height),
          priority: 'very-low',
          networkPriority: 'very-low',
        });
      } catch {
        if (!link.active) return;
        // Some engines accept rate limits but reject scaling or priority.
        link.basic = true;
        await set({});
      }
    }, failed);
    linkApplies.set(link, apply);
    ctrl.linkList.push(link);
    link.update();
    if (ctrl.local) request(ctrl.local);
    return link;
  }
  const statsScratch = {
    callTier: 0,
    callChanges: 0,
    callTargetFps: 10,
    callSendTier: 0,
    callNetTier: 0,
    callRateErrors: 0,
    callOverCap: 0,
    callBasicCaps: 0,
    callTxFps: undefined,
    callTxHeight: undefined,
    callTxKbps: undefined,
  };
  function computeStats() {
    const local = ctrl.local;
    let sendTier = local;
    let netTier = 0;
    let overCap = 0;
    let basicCaps = 0;
    let minFps = Infinity;
    let minHeight = Infinity;
    let sumKbps = 0;
    const linkList = ctrl.linkList;
    const len = linkList.length;
    let allHaveKbps = len > 0;
    for (let i = 0; i < len; i++) {
      const l = linkList[i];
      const t = l._target;
      if (t > sendTier) sendTier = t;
      if (l.netTier > netTier) netTier = l.netTier;
      if (l.excess >= 2) overCap++;
      if (l.basic) basicCaps++;
      const fps = l.fps;
      if (fps >= 0 && fps < minFps) minFps = fps;
      const h = l.height;
      if (h >= 0 && h < minHeight) minHeight = h;
      if (allHaveKbps) {
        const kbps = l.kbps;
        if (kbps >= 0) sumKbps += kbps;
        else allHaveKbps = false;
      }
    }
    statsScratch.callTier = local;
    statsScratch.callChanges = ctrl.changes;
    statsScratch.callTargetFps = tiers[local].fps;
    statsScratch.callSendTier = sendTier;
    statsScratch.callNetTier = netTier;
    statsScratch.callRateErrors = ctrl.errors;
    statsScratch.callOverCap = overCap;
    statsScratch.callBasicCaps = basicCaps;
    statsScratch.callTxFps = minFps === Infinity ? undefined : minFps;
    statsScratch.callTxHeight = minHeight === Infinity ? undefined : minHeight;
    statsScratch.callTxKbps = allHaveKbps ? sumKbps : undefined;
    return statsScratch;
  }
  function fillStats(out) {
    const s = computeStats();
    out.callTier = s.callTier;
    out.callChanges = s.callChanges;
    out.callTargetFps = s.callTargetFps;
    out.callSendTier = s.callSendTier;
    out.callNetTier = s.callNetTier;
    out.callRateErrors = s.callRateErrors;
    out.callOverCap = s.callOverCap;
    out.callBasicCaps = s.callBasicCaps;
    out.callTxFps = s.callTxFps;
    out.callTxHeight = s.callTxHeight;
    out.callTxKbps = s.callTxKbps;
    return out;
  }
  return {
    attach,
    observe: policy.observe,
    computeStats,
    fillStats,
    stats() {
      const s = computeStats();
      return {
        callTier: s.callTier,
        callChanges: s.callChanges,
        callTargetFps: s.callTargetFps,
        callSendTier: s.callSendTier,
        callNetTier: s.callNetTier,
        callRateErrors: s.callRateErrors,
        callOverCap: s.callOverCap,
        callBasicCaps: s.callBasicCaps,
        callTxFps: s.callTxFps,
        callTxHeight: s.callTxHeight,
        callTxKbps: s.callTxKbps,
      };
    },
  };
}

// Lightweight budget tracker for voice-only call peers (no local camera track):
// still observes gameplay load and asks remote senders to step down video tiers
// so a struggling phone isn't forced to decode three full 10fps streams.
export function receiveOnlyControl(onTier, { floorTier = 0 } = {}) {
  const floor = validTier(floorTier) ? floorTier : 0;
  let local = floor;
  const policy = videoBudget(
    (level) => {
      local = level;
      onTier(level);
    },
    { maxTier: 3, floorTier: floor },
  );
  return {
    get tier() {
      return local;
    },
    observe: policy.observe,
    fillStats(out) {
      out.callTier = local;
      out.callChanges = policy.changes;
      out.callTargetFps = tiers[local].fps;
      return out;
    },
    stats: () => policy.stats(),
  };
}

// Detect silently paused or decoder-stalled remote call videos (common on WebKit/Safari
// after audio route changes or brief background glitches) and gently kick playback
// without tearing down the RTCPeerConnection or disrupting game frames.
export function watchRemoteVideo(state, video, framesDecoded, play, blocked = false) {
  const stream = video?.srcObject;
  const tracks = stream?.getVideoTracks?.();
  let hasLiveVideo = false;
  if (tracks) {
    for (let i = 0; i < tracks.length; i++) {
      const t = tracks[i];
      if (t.readyState === 'live' && !t.muted) {
        hasLiveVideo = true;
        break;
      }
    }
  }
  if (!hasLiveVideo) {
    state.stallTicks = 0;
    return false;
  }
  if (video.paused === true && !blocked) {
    state.stallTicks = 0;
    void play();
    return true;
  }
  if (state.cooldown > 0) {
    state.cooldown--;
    if (Number.isFinite(framesDecoded)) state.lastFrames = framesDecoded;
    return false;
  }
  if (!Number.isFinite(framesDecoded) || framesDecoded <= 0) {
    state.stallTicks = 0;
    return false;
  }
  if (state.lastFrames === framesDecoded) {
    state.stallTicks = (state.stallTicks ?? 0) + 1;
    if (state.stallTicks >= 6) {
      state.stallTicks = 0;
      state.cooldown = 15;
      try {
        video.srcObject = null;
        video.srcObject = stream;
      } catch {}
      void play();
      return true;
    }
  } else {
    state.lastFrames = framesDecoded;
    state.stallTicks = 0;
  }
  return false;
}

function classifyPairRoute(report, pair) {
  if (!pair) return 0;
  const local = report.get(pair.localCandidateId);
  const localKind = local !== undefined ? local.candidateType : undefined;
  if (localKind === 'relay') return 2;
  const remote = report.get(pair.remoteCandidateId);
  const remoteKind = remote !== undefined ? remote.candidateType : undefined;
  if (remoteKind === 'relay') return 2;
  const localDirect = localKind === 'host' || localKind === 'srflx' || localKind === 'prflx';
  const remoteDirect = remoteKind === 'host' || remoteKind === 'srflx' || remoteKind === 'prflx';
  return localDirect && remoteDirect ? 1 : 0;
}

// Single-pass RTCStatsReport inspector for call.mjs and group-call.mjs:
// computes selected route, feeds outbound videoLink congestion tracking, and dispatches inbound-rtp rows in one scan.
export function sampleCallReport(report, videoLink, onInboundVideo, onInboundAudio) {
  if (!report || typeof report.values !== 'function') {
    videoLink?.observeParsed(undefined, null, null);
    return 'unknown';
  }
  const hasGet = typeof report.get === 'function';
  let transportFound = false;
  let transportDirect = true;
  let transportRelay = false;
  let selectedFound = false;
  let selectedDirect = true;
  let selectedRelay = false;
  let nominatedPair = null;
  let nominatedCount = 0;

  let selectedId;
  let selectedRtt;
  let fallbackRtt;
  let outbound = null;
  let extraOutbound = null;

  for (const row of report.values()) {
    const type = row.type;
    if (type === 'inbound-rtp') {
      if (row.kind === 'video') onInboundVideo(row);
      else if (row.kind === 'audio') onInboundAudio(row);
      continue;
    }
    if (type === 'outbound-rtp') {
      if (videoLink && row.kind === 'video') {
        if (outbound === null) outbound = row;
        else {
          if (extraOutbound === null) extraOutbound = [outbound];
          extraOutbound.push(row);
        }
      }
      continue;
    }
    if (type === 'transport') {
      const id = row.selectedCandidatePairId;
      if (id) {
        const pair = hasGet ? report.get(id) : undefined;
        if (selectedId === undefined) {
          selectedId = id;
          if (pair && Number.isFinite(pair.currentRoundTripTime)) {
            selectedRtt = pair.currentRoundTripTime * 1000;
          }
        }
        if (hasGet) {
          transportFound = true;
          if (!transportRelay) {
            const cls = classifyPairRoute(report, pair);
            if (cls === 2) transportRelay = true;
            else if (cls === 0) transportDirect = false;
          }
        }
      }
      continue;
    }
    if (transportFound && selectedRtt !== undefined) continue;
    if (type === 'candidate-pair') {
      if (hasGet && !transportFound) {
        if (row.selected === true) {
          selectedFound = true;
          if (!selectedRelay) {
            const cls = classifyPairRoute(report, row);
            if (cls === 2) selectedRelay = true;
            else if (cls === 0) selectedDirect = false;
          }
        } else if (!selectedFound && row.nominated && row.state === 'succeeded') {
          nominatedCount++;
          if (nominatedCount === 1) nominatedPair = row;
        }
      }
      if (selectedRtt === undefined && Number.isFinite(row.currentRoundTripTime)) {
        if (selectedId && row.id === selectedId) {
          selectedRtt = row.currentRoundTripTime * 1000;
        } else if (row.state === 'succeeded' && (row.nominated || row.selected)) {
          fallbackRtt = row.currentRoundTripTime * 1000;
        }
      }
    }
  }

  if (videoLink) {
    if (selectedId !== undefined && selectedRtt === undefined && !hasGet) {
      for (const row of report.values()) {
        if (row.type === 'candidate-pair' && row.id === selectedId && Number.isFinite(row.currentRoundTripTime)) {
          selectedRtt = row.currentRoundTripTime * 1000;
          break;
        }
      }
    }
    const rttMs = selectedRtt !== undefined ? selectedRtt : fallbackRtt;
    videoLink.observeParsed(rttMs, outbound, extraOutbound);
  }

  if (!hasGet) return 'unknown';
  if (transportFound) return transportRelay ? 'relay' : transportDirect ? 'direct' : 'unknown';
  if (selectedFound) return selectedRelay ? 'relay' : selectedDirect ? 'direct' : 'unknown';
  if (nominatedCount === 1) {
    const cls = classifyPairRoute(report, nominatedPair);
    return cls === 2 ? 'relay' : cls === 1 ? 'direct' : 'unknown';
  }
  return 'unknown';
}
