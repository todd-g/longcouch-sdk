// Camera work is expendable. This module owns no emulator, microphone or clip controls.
export const cameraConstraints = {
  width: { ideal: 240 },
  height: { ideal: 180 },
  frameRate: { ideal: 10 },
  facingMode: 'user',
};
export function validCallSdp(sdp, maxSdp = 32768) {
  if (typeof sdp !== 'string' || sdp.length > maxSdp || !sdp.startsWith('v=0')) return false;
  const tracks = sdp.match(/^m=\S+/gm);
  if (!tracks || tracks.length < 1 || tracks.length > 2) return false;
  if (!tracks.includes('m=audio')) return false;
  if (new Set(tracks).size !== tracks.length) return false;
  return tracks.every((m) => m === 'm=audio' || m === 'm=video');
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

function processOutbound(link, row, rttMs, target, previous) {
  const seconds = (row.timestamp - previous?.timestamp) / 1000;
  if (seconds > 0 && seconds < 5) {
    link.fps = (row.framesEncoded - previous.framesEncoded) / seconds;
    link.excess = link.fps > tiers[target].fps + 1.5 ? link.excess + 1 : 0;
    link.kbps = ((row.bytesSent - previous.bytesSent) * 0.008) / seconds;
    const elapsed = seconds * 1000;
    const bwLimited = row.qualityLimitationReason === 'bandwidth';
    const congested = bwLimited || (Number.isFinite(rttMs) && rttMs >= 120);
    const severeCongested = (bwLimited && link.netTier >= 2) || (Number.isFinite(rttMs) && rttMs >= 200);
    const clear = !bwLimited && (!Number.isFinite(rttMs) || rttMs < 85);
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
  link.height = row.frameHeight;
  if (previous) {
    previous.timestamp = row.timestamp;
    previous.framesEncoded = row.framesEncoded;
    previous.bytesSent = row.bytesSent;
    return previous;
  }
  return { timestamp: row.timestamp, framesEncoded: row.framesEncoded, bytesSent: row.bytesSent };
}

export function cameraControl(track, group = false, { floorTier = 0 } = {}) {
  let local = validTier(floorTier) ? floorTier : 0,
    errors = 0;
  const links = new Set();
  const failed = () => errors++;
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
  if (local) void capture(local);
  const policy = videoBudget(
    (tier) => {
      local = tier;
      void capture(tier);
      for (const link of links) {
        link.update();
        link.request(tier);
      }
    },
    { floorTier: local },
  );
  function attach(sender, request, initial = 0) {
    let remote = validTier(initial) ? initial : 0,
      target,
      previous;
    const apply = serialized(async (level) => {
      if (!links.has(link)) return;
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
        if (!links.has(link)) return;
        // Some engines accept rate limits but reject scaling or priority.
        link.basic = true;
        await set({});
      }
    }, failed);
    const link = {
      request,
      netTier: 0,
      netBusy: 0,
      netSevere: 0,
      netEasy: 0,
      update() {
        const next = Math.max(local, remote, link.netTier);
        if (target === next) return;
        target = next;
        link.excess = 0;
        void apply(next);
      },
      limit(level) {
        if (!validTier(level) || !links.has(link)) return;
        remote = level;
        link.update();
      },
      observeParsed(rttMs, outbound, extraOutbound) {
        link.fps = link.kbps = link.height = undefined;
        if (extraOutbound !== null) {
          for (let i = 0; i < extraOutbound.length; i++) {
            previous = processOutbound(link, extraOutbound[i], rttMs, target, previous);
          }
        } else if (outbound !== null) {
          previous = processOutbound(link, outbound, rttMs, target, previous);
        }
      },
      observe(report) {
        link.fps = link.kbps = link.height = undefined;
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
          } else if (type === 'transport') {
            if (selectedId === undefined && row.selectedCandidatePairId) {
              selectedId = row.selectedCandidatePairId;
              if (hasGet) {
                const pair = report.get(selectedId);
                if (pair && Number.isFinite(pair.currentRoundTripTime)) {
                  selectedRtt = pair.currentRoundTripTime * 1000;
                }
              }
            }
          } else if (selectedRtt === undefined && type === 'candidate-pair') {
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
            previous = processOutbound(link, extraOutbound[i], rttMs, target, previous);
          }
        } else if (outbound !== null) {
          previous = processOutbound(link, outbound, rttMs, target, previous);
        }
      },
      get target() {
        return target;
      },
      close: () => links.delete(link),
    };
    links.add(link);
    link.update();
    if (local) request(local);
    return link;
  }
  return {
    attach,
    observe: policy.observe,
    stats() {
      let sendTier = local;
      let netTier = 0;
      let overCap = 0;
      let basicCaps = 0;
      let minFps = Infinity;
      let minHeight = Infinity;
      let sumKbps = 0;
      let allHaveKbps = links.size > 0;
      for (const l of links) {
        if (l.target > sendTier) sendTier = l.target;
        if (l.netTier > netTier) netTier = l.netTier;
        if (l.excess >= 2) overCap++;
        if (l.basic) basicCaps++;
        if (Number.isFinite(l.fps) && l.fps >= 0 && l.fps < minFps) minFps = l.fps;
        if (Number.isFinite(l.height) && l.height < minHeight) minHeight = l.height;
        if (allHaveKbps) {
          if (Number.isFinite(l.kbps) && l.kbps >= 0) sumKbps += l.kbps;
          else allHaveKbps = false;
        }
      }
      return {
        callTier: policy.tier,
        callChanges: policy.changes,
        callTargetFps: policy.targetFps,
        callSendTier: sendTier,
        callNetTier: netTier,
        callRateErrors: errors,
        callOverCap: overCap,
        callBasicCaps: basicCaps,
        callTxFps: minFps === Infinity ? undefined : minFps,
        callTxHeight: minHeight === Infinity ? undefined : minHeight,
        callTxKbps: allHaveKbps ? sumKbps : undefined,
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
  const localKind = report.get(pair?.localCandidateId)?.candidateType;
  if (localKind === 'relay') return 2;
  const remoteKind = report.get(pair?.remoteCandidateId)?.candidateType;
  if (remoteKind === 'relay') return 2;
  const localDirect = localKind === 'host' || localKind === 'srflx' || localKind === 'prflx';
  const remoteDirect = remoteKind === 'host' || remoteKind === 'srflx' || remoteKind === 'prflx';
  return localDirect && remoteDirect ? 1 : 0;
}

// Single-pass RTCStatsReport inspector for call.mjs and group-call.mjs:
// computes selected route, feeds outbound videoLink congestion tracking, and dispatches inbound-rtp rows in one scan.
export function sampleCallReport(report, videoLink, onInboundVideo, onInboundAudio) {
  if (!report?.values) {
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
    } else if (videoLink && type === 'outbound-rtp') {
      if (row.kind === 'video') {
        if (outbound === null) outbound = row;
        else {
          if (extraOutbound === null) extraOutbound = [outbound];
          extraOutbound.push(row);
        }
      }
    } else if (type === 'transport') {
      const id = row.selectedCandidatePairId;
      if (id) {
        if (selectedId === undefined) {
          selectedId = id;
          if (hasGet) {
            const pair = report.get(id);
            if (pair && Number.isFinite(pair.currentRoundTripTime)) {
              selectedRtt = pair.currentRoundTripTime * 1000;
            }
          }
        }
        if (hasGet) {
          transportFound = true;
          if (!transportRelay) {
            const cls = classifyPairRoute(report, report.get(id));
            if (cls === 2) transportRelay = true;
            else if (cls === 0) transportDirect = false;
          }
        }
      }
    } else if ((!transportFound || selectedRtt === undefined) && type === 'candidate-pair') {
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
