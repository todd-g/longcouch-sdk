// One capture per player. Only signaling travels through the room's existing
// ordered channels. Each opted-in pair gets its own direct media connection.
import {
  cameraControl,
  cameraConstraints,
  captureMedia,
  captureErrorMessage,
  receiveOnlyControl,
  sampleCallReport,
  validCallSdp,
  validTier,
  watchRemoteVideo,
} from './camera.mjs';
const capture = { audio: true, video: cameraConstraints };
const stop = (stream) => stream?.getTracks().forEach((track) => track.stop());
const liveTrack = (stream, kind) =>
  stream?.getTracks?.().find((t) => t.kind === kind && t.readyState === 'live') ?? null;
const maxSdp = 32768;
const validSdp = (sdp) => validCallSdp(sdp, maxSdp);
export function createGroupCall({
  seat,
  send,
  localVideo,
  remoteVideos,
  onState,
  videoFloor = 0,
  iceServers = [],
  nameOf = null,
}) {
  const peers = new Map();
  const peerList = [];
  let current,
    nextId = 0,
    closed = false,
    faults = 0;
  // Counter bitmask & scalar accumulators avoid dictionary churn and object spread in stats().
  // Bits: 1=videoFrames, 2=videoDrops, 4=videoFreezes, 8=audioSamples, 16=audioConcealed, 32=videoRecoveries
  let counterMask = 0;
  let cVideoFrames = 0;
  let cVideoDrops = 0;
  let cVideoFreezes = 0;
  let cAudioSamples = 0;
  let cAudioConcealed = 0;
  let cVideoRecoveries = 0;
  const resetCounters = () => {
    counterMask = 0;
    cVideoFrames = cVideoDrops = cVideoFreezes = cAudioSamples = cAudioConcealed = cVideoRecoveries = 0;
  };
  const live = () => {
    let n = 0;
    for (let i = 0; i < peerList.length; i++) if (peerList[i].link?.live) n++;
    return n;
  };
  for (const video of remoteVideos.values()) video.parentElement.hidden = true;

  function show(error) {
    let count = 0;
    let hasInvited = false;
    let needsPlay = false;
    let hasLink = false;
    for (let i = 0; i < peerList.length; i++) {
      const p = peerList[i];
      if (p.id) hasInvited = true;
      const link = p.link;
      if (link) {
        hasLink = true;
        if (link.live) count++;
        if (link.blocked) needsPlay = true;
      }
    }
    const invited = !closed && !error && !current && hasInvited;
    let phase = 'idle',
      message = invited
        ? 'Other players are in video chat.'
        : 'Join to share your camera and mic with everyone in video chat.';
    if (closed) {
      phase = 'closed';
      message = 'Video chat ended.';
    } else if (error) {
      phase = 'error';
      message = error;
    } else if (current) {
      if (!current.stream) {
        phase = 'requesting';
        message = 'Allow camera and microphone access.';
      } else if (count) {
        phase = 'live';
        message = 'Video chat · ' + (count + 1) + ' players';
      } else if (hasLink) {
        phase = 'connecting';
        message = 'Connecting video chat…';
      } else {
        phase = 'waiting';
        message = current.voiceOnly
          ? 'Camera unavailable — joined with voice only. Waiting for others.'
          : 'Preview only. Waiting for others to join.';
      }
    }
    onState({
      phase,
      message: needsPlay ? 'Tap to play incoming video and sound.' : message,
      joined: !!current,
      muted: !!current?.muted,
      invited,
      needsPlay,
    });
  }
  function transmit(p, payload) {
    try {
      return send(p.seat, payload) !== false;
    } catch {
      return false;
    }
  }
  function detach(p) {
    const link = p.link;
    if (!link) return;
    p.link = null;
    clearTimeout(link.deadline);
    link.cancelGather?.();
    link.videoLink?.close();
    link.pc?.close();
    stop(link.incoming);
    p.video.srcObject = null;
    p.video.parentElement.hidden = true;
  }
  function leave(error) {
    const s = current;
    if (!s) return;
    current = null;
    clearTimeout(s.deadline);
    clearInterval(s.poll);
    stop(s.stream);
    localVideo.srcObject = null;
    const snapshot = peerList.slice();
    for (let i = 0; i < snapshot.length; i++) {
      const p = snapshot[i];
      if (s.stream) transmit(p, { kind: 'leave', id: s.id });
      detach(p);
    }
    show(error);
  }
  function hasActiveCompany() {
    for (let i = 0; i < peerList.length; i++) {
      const p = peerList[i];
      if (p.id && !p.failed) return true;
    }
    return false;
  }
  function refresh() {
    // Once a call has had company, don't leave a lone camera running. One
    // departing player must not disconnect the rest of the group.
    if (current && (!peerList.length || (current.hadCompany && !hasActiveCompany()))) leave();
    else show();
  }

  async function play(p) {
    const link = p.link;
    if (!link || !p.video.srcObject) return;
    try {
      await p.video.play();
      link.blocked = false;
    } catch {
      link.blocked = true;
    }
    if (p.link === link) show();
  }
  async function sample(p) {
    const link = p.link;
    if (!link?.live || link.sampling) return;
    link.sampling = true;
    try {
      const report = await link.pc.getStats();
      if (p.link !== link) return;
      let inbound = link.inbound;
      if (!inbound) {
        inbound = link.inbound = { vf: 0, vd: 0, vz: 0, as: 0, ac: 0, df: -1 };
        link.onInboundVideo = (row) => {
          const fd = row.framesDecoded;
          if (Number.isFinite(fd)) {
            inbound.df = fd;
            const prev = inbound.vf;
            if (fd > prev) cVideoFrames += fd - prev;
            inbound.vf = fd;
            counterMask |= 1;
          }
          const dr = row.framesDropped;
          if (Number.isFinite(dr)) {
            const prev = inbound.vd;
            if (dr > prev) cVideoDrops += dr - prev;
            inbound.vd = dr;
            counterMask |= 2;
          }
          const fr = row.freezeCount;
          if (Number.isFinite(fr)) {
            const prev = inbound.vz;
            if (fr > prev) cVideoFreezes += fr - prev;
            inbound.vz = fr;
            counterMask |= 4;
          }
        };
        link.onInboundAudio = (row) => {
          const sr = row.totalSamplesReceived;
          if (Number.isFinite(sr)) {
            const prev = inbound.as;
            if (sr > prev) cAudioSamples += sr - prev;
            inbound.as = sr;
            counterMask |= 8;
          }
          const cs = row.concealedSamples;
          if (Number.isFinite(cs)) {
            const prev = inbound.ac;
            if (cs > prev) cAudioConcealed += cs - prev;
            inbound.ac = cs;
            counterMask |= 16;
          }
        };
        link.playPeer = () => play(p);
        link.videoWatch = {};
      }
      inbound.df = -1;
      // Accumulate deltas to retain history when a player leaves or rejoins.
      link.path = sampleCallReport(report, link.videoLink, link.onInboundVideo, link.onInboundAudio);
      if (watchRemoteVideo(link.videoWatch, p.video, inbound.df, link.playPeer, link.blocked)) {
        cVideoRecoveries++;
        counterMask |= 32;
      }
    } catch {
      // Stats collection must never affect play.
    } finally {
      link.sampling = false;
    }
  }
  function failed(p, link, notify = true) {
    if (p.link !== link || !current) return;
    if (notify) {
      faults++;
      transmit(p, { kind: 'drop', id: current.id, to: p.id });
    }
    p.failed = true;
    detach(p);
    if (!hasActiveCompany()) leave('Video chat interrupted. Join again to retry.');
    else show();
  }

  async function describe(p, link, description) {
    const pc = link.pc;
    try {
      if (description) await pc.setRemoteDescription(description);
      if (p.link !== link || description?.type === 'answer') return;
      await pc.setLocalDescription();
      if (p.link !== link) return;
      // Send one complete description per direction, without a separate
      // signaling server or a burst of candidate messages in the input queue.
      if (pc.iceGatheringState !== 'complete')
        await new Promise((resolve) => {
          function done() {
            clearTimeout(timer);
            pc.onicegatheringstatechange = null;
            link.cancelGather = null;
            resolve();
          }
          const timer = setTimeout(done, 3000);
          link.cancelGather = done;
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') done();
          };
        });
      if (p.link !== link) return;
      const { sdp } = pc.localDescription;
      if (!validSdp(sdp) || !transmit(p, { kind: 'description', id: current.id, to: p.id, sdp })) failed(p, link);
    } catch {
      failed(p, link);
    }
  }

  function connect(p) {
    const s = current;
    if (!s?.stream || !p.id || p.link || p.failed) return;
    s.hadCompany = true;
    const link = (p.link = {
      pc: null,
      deadline: undefined,
      cancelGather: null,
      incoming: null,
      sender: null,
      videoLink: null,
      live: false,
      sampling: false,
      blocked: false,
      received: false,
      remoteTier: 0,
      path: '',
      inbound: null,
      onInboundVideo: null,
      onInboundAudio: null,
      playPeer: null,
      videoWatch: null,
    });
    try {
      const pc = (link.pc = new RTCPeerConnection({ iceServers }));
      link.deadline = setTimeout(() => failed(p, link), 20000);
      pc.ontrack = ({ track }) => {
        if (p.link !== link || !['audio', 'video'].includes(track.kind)) return;
        const stream = (link.incoming ??= new MediaStream());
        if (stream.getTracks().some((t) => t.kind === track.kind)) return;
        stream.addTrack(track);
        track.onended = () => failed(p, link);
        p.video.muted = false;
        p.video.playsInline = true;
        if (p.video.srcObject !== stream) p.video.srcObject = stream;
        p.video.parentElement.hidden = false;
        void play(p);
      };
      pc.onconnectionstatechange = () => {
        if (p.link !== link) return;
        if (['failed', 'disconnected', 'closed'].includes(pc.connectionState)) return failed(p, link);
        if (pc.connectionState !== 'connected' || link.live) return;
        link.live = true;
        clearTimeout(link.deadline);
        clearTimeout(s.deadline);
        link.videoLink =
          s.camera && link.sender
            ? s.camera.attach(
                link.sender,
                (tier) => transmit(p, { kind: 'quality', id: s.id, to: p.id, tier }),
                link.remoteTier,
              )
            : null;
        if (!s.camera && s.rxBudget?.tier) {
          transmit(p, { kind: 'quality', id: s.id, to: p.id, tier: s.rxBudget.tier });
        }
        void sample(p);
        show();
      };
      for (const track of s.stream.getTracks()) {
        const sender = pc.addTrack(track, s.stream);
        if (track.kind === 'video') link.sender = sender;
      }
      if (s.voiceOnly) pc.addTransceiver?.('video', { direction: 'recvonly' });
      // The lower seat always offers, including guest-to-guest pairs.
      if (seat < p.seat) void describe(p, link);
    } catch {
      failed(p, link);
    }
  }

  function announce(p) {
    if (!current?.stream) return;
    if (!transmit(p, { kind: 'ready', id: current.id })) {
      p.failed = true;
      faults++;
      return;
    }
    connect(p);
  }
  function receive(from, payload) {
    const p = peers.get(from);
    if (closed || !p || !Number.isSafeInteger(payload?.id) || payload.id <= 0) return;
    const { kind, id, to, sdp } = payload;
    // A new attempt must follow the previous Leave. A repeated Ready may
    // never replace a healthy link or force another negotiation.
    if (kind === 'ready' && id > p.seen && (!p.id || p.failed)) {
      p.seen = p.id = id;
      p.failed = false;
      if (current) current.hadCompany = true;
      // A new member can arrive after our first announcement. Echo just once
      // for each new remote Join, even if messages cross in flight.
      announce(p);
      refresh();
      return;
    }
    if (id !== p.id) return;
    if (kind === 'leave') {
      p.id = 0;
      detach(p);
      refresh();
      return;
    }
    const link = p.link;
    if (!link || to !== current?.id) return;
    if (kind === 'quality' && validTier(payload.tier)) {
      link.remoteTier = payload.tier;
      link.videoLink?.limit(payload.tier);
      return;
    }
    if (kind === 'drop') return failed(p, link, false);
    if (kind !== 'description' || link.received || !validSdp(sdp)) return;
    link.received = true;
    void describe(p, link, { type: seat < from ? 'answer' : 'offer', sdp });
  }

  function setPeers(seats) {
    if (closed) return;
    const allowed = new Set(
      seats.filter((n) => Number.isInteger(n) && n >= 1 && n <= 4 && n !== seat && remoteVideos.has(n)),
    );
    let changed = false;
    const removed = [];
    const added = [];
    for (const [n, p] of peers)
      if (!allowed.has(n)) {
        peers.delete(n);
        removed.push(p);
        changed = true;
      }
    for (const n of allowed)
      if (!peers.has(n)) {
        const p = { seat: n, video: remoteVideos.get(n), seen: 0, id: 0 };
        peers.set(n, p);
        added.push(p);
        changed = true;
      }
    if (changed) {
      peerList.length = 0;
      for (const p of peers.values()) peerList.push(p);
    }
    for (let i = 0; i < removed.length; i++) detach(removed[i]);
    for (let i = 0; i < added.length; i++) {
      if (closed) return;
      if (peers.get(added[i].seat) === added[i]) announce(added[i]);
    }
    refresh();
  }

  async function join() {
    if (closed || current || !peerList.length) return;
    let hadCompany = false;
    for (let i = 0; i < peerList.length; i++) {
      const p = peerList[i];
      if (p.id) hadCompany = true;
      p.failed = false;
    }
    const s = (current = { id: ++nextId, muted: false, hadCompany });
    resetCounters();
    show();
    s.deadline = setTimeout(() => {
      if (current === s) leave('Video chat timed out. Join again to retry.');
    }, 120000);
    try {
      const stream = await captureMedia(capture);
      if (current !== s) return stop(stream);
      s.stream = stream;
      if (!stream.getAudioTracks().length) throw Error();
      s.voiceOnly = !stream.getVideoTracks().length;
      for (const track of stream.getTracks()) {
        if (track.readyState === 'ended') throw Error();
        if (track.kind === 'audio') track.enabled = !s.muted;
        track.onended = () => {
          if (current !== s) return;
          faults++;
          leave('Camera or microphone disconnected.');
        };
      }
      s.camera = s.voiceOnly ? null : cameraControl(stream.getVideoTracks()[0], true, { floorTier: videoFloor });
      s.rxBudget = s.voiceOnly
        ? receiveOnlyControl(
            (tier) => {
              if (current !== s) return;
              for (let i = 0; i < peerList.length; i++) {
                const p = peerList[i];
                if (p.link?.live) transmit(p, { kind: 'quality', id: s.id, to: p.id, tier });
              }
            },
            { floorTier: videoFloor },
          )
        : null;
      localVideo.muted = true;
      localVideo.playsInline = true;
      localVideo.srcObject = stream;
      localVideo.play().catch(() => {});
      s.poll = setInterval(() => {
        for (let i = 0; i < peerList.length; i++) sample(peerList[i]);
      }, 1000);
      for (let i = 0; i < peerList.length; i++) announce(peerList[i]);
      if (current !== s) return;
      let allFailed = true;
      for (let i = 0; i < peerList.length; i++) {
        if (!peerList[i].failed) {
          allFailed = false;
          break;
        }
      }
      if (allFailed) return leave('Video chat unavailable. Join again to retry.');
      refresh();
    } catch (error) {
      if (current !== s) return;
      faults++;
      leave(captureErrorMessage(error));
    }
  }

  return {
    join,
    localTrack: () => current?.stream?.getVideoTracks()[0] ?? null,
    media() {
      if (!current?.stream || !live()) return { live: false, participants: [] };
      const participants = [
        {
          seat,
          local: true,
          name: nameOf?.(seat) || 'You',
          video: liveTrack(current.stream, 'video'),
          audio: liveTrack(current.stream, 'audio'),
          stream: current.stream,
          muted: !!current.muted,
        },
      ];
      for (let i = 0; i < peerList.length; i++) {
        const p = peerList[i];
        if (!p.link?.live || !p.link.incoming) continue;
        participants.push({
          seat: p.seat,
          local: false,
          name: nameOf?.(p.seat) || 'Player ' + p.seat,
          video: liveTrack(p.link.incoming, 'video'),
          audio: liveTrack(p.link.incoming, 'audio'),
          stream: p.link.incoming,
          muted: false,
        });
      }
      participants.sort((a, b) => a.seat - b.seat);
      return { live: true, split: 'quad', participants };
    },
    receive,
    setPeers,
    leave: () => leave(),
    play: () => {
      const promises = [];
      for (let i = 0; i < peerList.length; i++) promises.push(play(peerList[i]));
      return Promise.all(promises);
    },
    mute(value) {
      if (!current) return;
      current.muted = !!value;
      const tracks = current.stream?.getAudioTracks();
      if (tracks) {
        const en = !current.muted;
        for (let i = 0; i < tracks.length; i++) tracks[i].enabled = en;
      }
      show();
    },
    observe(data, ms) {
      if (live()) {
        current?.camera?.observe(data, ms);
        current?.rxBudget?.observe(data, ms);
      }
    },
    stats() {
      let count = 0;
      let callDirect = 0;
      let callRelay = 0;
      let callUnknown = 0;
      for (let i = 0; i < peerList.length; i++) {
        const link = peerList[i].link;
        if (!link?.live) continue;
        count++;
        const path = link.path;
        if (path === 'direct') callDirect++;
        else if (path === 'relay') callRelay++;
        else callUnknown++;
      }
      const cam = current?.camera;
      const callLive = count > 0 ? 1 : 0;
      const callMuted = current?.muted ? 1 : 0;
      if (cam && counterMask === 31) {
        const s = cam.computeStats();
        return {
          callVideoFrames: cVideoFrames,
          callVideoDrops: cVideoDrops,
          callVideoFreezes: cVideoFreezes,
          callAudioSamples: cAudioSamples,
          callAudioConcealed: cAudioConcealed,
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
          callDirect,
          callRelay,
          callUnknown,
          callPeers: count,
          callLive,
          callMuted,
          callFaults: faults,
        };
      }
      const ctrl = cam ?? current?.rxBudget;
      /** @type {any} */
      const out = {
        callDirect,
        callRelay,
        callUnknown,
        callPeers: count,
        callLive,
        callMuted,
        callFaults: faults,
      };
      if (counterMask !== 0) {
        if ((counterMask & 1) !== 0) out.callVideoFrames = cVideoFrames;
        if ((counterMask & 2) !== 0) out.callVideoDrops = cVideoDrops;
        if ((counterMask & 4) !== 0) out.callVideoFreezes = cVideoFreezes;
        if ((counterMask & 8) !== 0) out.callAudioSamples = cAudioSamples;
        if ((counterMask & 16) !== 0) out.callAudioConcealed = cAudioConcealed;
        if ((counterMask & 32) !== 0) out.callVideoRecoveries = cVideoRecoveries;
      }
      if (ctrl) ctrl.fillStats(out);
      return out;
    },
    close() {
      if (closed) return;
      closed = true;
      leave();
      for (let i = 0; i < peerList.length; i++) detach(peerList[i]);
      peers.clear();
      peerList.length = 0;
    },
  };
}
