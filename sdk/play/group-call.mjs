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
  let current,
    nextId = 0,
    closed = false,
    counters = {},
    faults = 0;
  const live = () => {
    let n = 0;
    for (const p of peers.values()) if (p.link?.live) n++;
    return n;
  };
  for (const video of remoteVideos.values()) video.parentElement.hidden = true;

  function show(error) {
    let count = 0;
    let hasInvited = false;
    let needsPlay = false;
    let hasLink = false;
    for (const p of peers.values()) {
      if (p.id) hasInvited = true;
      if (p.link) {
        hasLink = true;
        if (p.link.live) count++;
        if (p.link.blocked) needsPlay = true;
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
    for (const p of peers.values()) {
      if (s.stream) transmit(p, { kind: 'leave', id: s.id });
      detach(p);
    }
    show(error);
  }
  function hasActiveCompany() {
    for (const p of peers.values()) if (p.id && !p.failed) return true;
    return false;
  }
  function refresh() {
    // Once a call has had company, don't leave a lone camera running. One
    // departing player must not disconnect the rest of the group.
    if (current && (!peers.size || (current.hadCompany && !hasActiveCompany()))) leave();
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
      link.decodedVideoFrames = undefined;
      if (!link.onInboundVideo) {
        const last = link.last;
        link.onInboundVideo = (row) => {
          const fd = row.framesDecoded;
          link.decodedVideoFrames = fd;
          if (Number.isFinite(fd)) {
            const prev = last.callVideoFrames ?? 0;
            counters.callVideoFrames = (counters.callVideoFrames ?? 0) + (fd > prev ? fd - prev : 0);
            last.callVideoFrames = fd;
          }
          const dr = row.framesDropped;
          if (Number.isFinite(dr)) {
            const prev = last.callVideoDrops ?? 0;
            counters.callVideoDrops = (counters.callVideoDrops ?? 0) + (dr > prev ? dr - prev : 0);
            last.callVideoDrops = dr;
          }
          const fr = row.freezeCount;
          if (Number.isFinite(fr)) {
            const prev = last.callVideoFreezes ?? 0;
            counters.callVideoFreezes = (counters.callVideoFreezes ?? 0) + (fr > prev ? fr - prev : 0);
            last.callVideoFreezes = fr;
          }
        };
        link.onInboundAudio = (row) => {
          const sr = row.totalSamplesReceived;
          if (Number.isFinite(sr)) {
            const prev = last.callAudioSamples ?? 0;
            counters.callAudioSamples = (counters.callAudioSamples ?? 0) + (sr > prev ? sr - prev : 0);
            last.callAudioSamples = sr;
          }
          const cs = row.concealedSamples;
          if (Number.isFinite(cs)) {
            const prev = last.callAudioConcealed ?? 0;
            counters.callAudioConcealed = (counters.callAudioConcealed ?? 0) + (cs > prev ? cs - prev : 0);
            last.callAudioConcealed = cs;
          }
        };
        link.playPeer = () => play(p);
      }
      // Accumulate deltas to retain history when a player leaves or rejoins.
      link.path = sampleCallReport(report, link.videoLink, link.onInboundVideo, link.onInboundAudio);
      if (
        watchRemoteVideo((link.videoWatch ??= {}), p.video, link.decodedVideoFrames, link.playPeer, link.blocked)
      ) {
        counters.callVideoRecoveries = (counters.callVideoRecoveries ?? 0) + 1;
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
    const link = (p.link = { last: {} });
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
    for (const [n, p] of peers)
      if (!allowed.has(n)) {
        peers.delete(n);
        detach(p);
      }
    for (const n of allowed)
      if (!peers.has(n)) {
        const p = { seat: n, video: remoteVideos.get(n), seen: 0, id: 0 };
        peers.set(n, p);
        announce(p);
      }
    refresh();
  }

  async function join() {
    if (closed || current || !peers.size) return;
    let hadCompany = false;
    for (const p of peers.values()) {
      if (p.id) hadCompany = true;
      p.failed = false;
    }
    const s = (current = { id: ++nextId, muted: false, hadCompany });
    counters = {};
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
              for (const p of peers.values()) {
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
        for (const p of peers.values()) void sample(p);
      }, 1000);
      for (const p of peers.values()) announce(p);
      if (current !== s) return;
      let allFailed = true;
      for (const p of peers.values()) {
        if (!p.failed) {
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
      for (const p of peers.values()) {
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
      for (const p of peers.values()) promises.push(play(p));
      return Promise.all(promises);
    },
    mute(value) {
      if (!current) return;
      current.muted = !!value;
      current.stream?.getAudioTracks().forEach((t) => {
        t.enabled = !current.muted;
      });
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
      for (const p of peers.values()) {
        if (!p.link?.live) continue;
        count++;
        const path = p.link.path;
        if (path === 'direct') callDirect++;
        else if (path === 'relay') callRelay++;
        else callUnknown++;
      }
      return {
        ...counters,
        ...(current?.camera?.stats() ?? current?.rxBudget?.stats()),
        callDirect,
        callRelay,
        callUnknown,
        callPeers: count,
        callLive: Number(count > 0),
        callMuted: Number(!!current?.muted),
        callFaults: faults,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      leave();
      for (const p of peers.values()) detach(p);
      peers.clear();
    },
  };
}
