// One instance per paired game channel. Only invitations and complete descriptions
// cross that channel. No camera, mic or RTCPeerConnection until a local Join.
import {
  cameraControl,
  cameraConstraints as video,
  captureMedia,
  captureErrorMessage,
  receiveOnlyControl,
  sampleCallReport,
  validCallSdp,
  validTier,
  watchRemoteVideo,
} from './camera.mjs';
const maxSdp = 32768;
const endTracks = (stream) => {
  if (!stream) return;
  const tracks = stream.getTracks();
  for (let i = 0; i < tracks.length; i++) tracks[i].stop();
};
const liveTrack = (stream, kind) => {
  const tracks = stream?.getTracks?.();
  if (!tracks) return null;
  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (t.kind === kind && t.readyState === 'live') return t;
  }
  return null;
};

export function createCall({
  guest,
  send,
  localVideo,
  remoteVideo,
  onState,
  videoFloor = 0,
  iceServers = [],
  nameOf = null,
}) {
  let current,
    remote,
    nextId = 0,
    lastRemote = 0,
    closed = false,
    faults = 0,
    counters = {};
  let phase = 'idle',
    message = 'Join to share your camera and microphone.';
  function show(next = phase, text = message) {
    phase = next;
    message = text;
    const needsPlay = !!current?.needsPlay;
    onState({
      phase,
      message: needsPlay ? 'Tap to play the other player’s video and sound.' : message,
      joined: !!current,
      muted: !!current?.muted,
      invited: !!remote && !current,
      needsPlay,
    });
  }

  function transmit(payload) {
    try {
      return send(payload) !== false;
    } catch {
      return false;
    }
  }

  function finish(next, text, notify = true) {
    const s = current;
    const to = remote?.id;
    current = remote = null;
    if (s) {
      clearInterval(s.poll);
      clearTimeout(s.deadline);
      s.cancelGather?.();
      if (notify) transmit({ kind: 'leave', id: s.id, to });
      s.videoLink?.close();
      s.pc?.close();
      endTracks(s.stream);
      endTracks(s.incoming);
      localVideo.srcObject = remoteVideo.srcObject = null;
    }
    if (!closed || next === 'closed') show(next, text);
  }
  function fail(s, text = 'Video chat interrupted. Join again to retry.') {
    if (current !== s) return;
    faults++;
    finish('error', text);
  }
  function signal(s, kind, extra) {
    if (current !== s) return;
    if (!transmit({ kind, id: s.id, ...extra })) fail(s);
  }
  async function play() {
    const s = current;
    if (!s?.incoming) return;
    try {
      await remoteVideo.play();
      if (current === s && s.needsPlay) {
        s.needsPlay = false;
        show();
      }
    } catch {
      if (current !== s) return;
      s.needsPlay = true;
      show();
    }
  }

  // Store only inbound counters. Never pass raw RTC stats, candidates, device
  // labels or browser exception text into gameplay reports.
  async function sample(s) {
    if (s.sampling) return;
    s.sampling = true;
    try {
      const report = await s.pc.getStats();
      if (current !== s) return;
      s.decodedVideoFrames = undefined;
      if (!s.onInboundVideo) {
        s.onInboundVideo = (row) => {
          s.decodedVideoFrames = row.framesDecoded;
          counters.callVideoFrames = row.framesDecoded ?? 0;
          counters.callVideoDrops = row.framesDropped ?? 0;
          counters.callVideoFreezes = row.freezeCount ?? 0;
        };
        s.onInboundAudio = (row) => {
          counters.callAudioSamples = row.totalSamplesReceived ?? 0;
          counters.callAudioConcealed = row.concealedSamples ?? 0;
        };
      }
      s.path = sampleCallReport(report, s.videoLink, s.onInboundVideo, s.onInboundAudio);
      if (watchRemoteVideo((s.videoWatch ??= {}), remoteVideo, s.decodedVideoFrames, play, s.needsPlay)) {
        counters.callVideoRecoveries = (counters.callVideoRecoveries ?? 0) + 1;
      }
    } catch {
      // A missing stats API cannot interrupt play or the call.
    } finally {
      s.sampling = false;
    }
  }

  async function negotiate(s, description) {
    const pc = s.pc;
    try {
      if (description) await pc.setRemoteDescription(description);
      if (current !== s || (description && !guest)) return;
      // Host always offers, guest always answers. Bundle host candidates into
      // the description instead of interleaving ICE messages with game inputs.
      await pc.setLocalDescription();
      if (current !== s) return;
      if (pc.iceGatheringState !== 'complete')
        await new Promise((resolve) => {
          function done() {
            clearTimeout(timer);
            pc.onicegatheringstatechange = null;
            s.cancelGather = null;
            resolve();
          }
          const timer = setTimeout(done, 3000);
          s.cancelGather = done;
          pc.onicegatheringstatechange = () => {
            if (pc.iceGatheringState === 'complete') done();
          };
        });
      if (current !== s) return;
      const { sdp } = pc.localDescription;
      if (sdp.length > maxSdp) return fail(s);
      signal(s, 'description', { to: remote.id, sdp });
    } catch {
      fail(s);
    }
  }

  function connect() {
    const s = current;
    if (!s?.stream || !remote?.ready || s.pc) return;
    try {
      const pc = (s.pc = new RTCPeerConnection({ iceServers }));
      clearTimeout(s.deadline);
      s.deadline = setTimeout(() => fail(s), 20000);
      show('connecting', 'Connecting video chat…');
      pc.ontrack = ({ track }) => {
        if (current !== s || (track.kind !== 'audio' && track.kind !== 'video')) return;
        if (!s.incoming) s.incoming = new MediaStream();
        const existing = s.incoming.getTracks();
        for (let i = 0; i < existing.length; i++) if (existing[i].kind === track.kind) return;
        s.incoming.addTrack(track);
        track.onended = () => fail(s);
        remoteVideo.muted = false;
        remoteVideo.playsInline = true;
        if (remoteVideo.srcObject !== s.incoming) remoteVideo.srcObject = s.incoming;
        if (phase === 'live') show();
        void play();
      };
      pc.onconnectionstatechange = () => {
        if (current !== s) return;
        const st = pc.connectionState;
        if (st === 'failed' || st === 'disconnected' || st === 'closed') return fail(s);
        if (st !== 'connected' || s.poll) return;
        clearTimeout(s.deadline);
        s.videoLink =
          s.camera && s.sender
            ? s.camera.attach(
                s.sender,
                (tier) => transmit({ kind: 'quality', id: s.id, to: remote.id, tier }),
                s.remoteTier,
              )
            : null;
        if (!s.camera && s.rxBudget?.tier) {
          transmit({ kind: 'quality', id: s.id, to: remote.id, tier: s.rxBudget.tier });
        }
        s.poll = setInterval(() => void sample(s), 1000);
        void sample(s);
        show('live', s.voiceOnly ? 'Voice chat connected (camera unavailable).' : 'Video chat connected.');
      };
      for (const track of s.stream.getTracks()) {
        const sender = pc.addTrack(track, s.stream);
        if (track.kind === 'video') s.sender = sender;
      }
      if (s.voiceOnly) pc.addTransceiver?.('video', { direction: 'recvonly' });
      if (!guest) void negotiate(s);
    } catch {
      fail(s);
    }
  }

  async function join() {
    if (closed || current) return;
    const s = (current = { id: ++nextId, muted: false });
    counters = {};
    show('requesting', 'Allow camera and microphone access.');
    signal(s, 'invite');
    if (current !== s) return;
    s.deadline = setTimeout(() => fail(s, 'Video chat timed out. Join again to retry.'), 120000);
    try {
      const stream = await captureMedia({ audio: true, video });
      // A browser prompt can outlive Leave, unpair, or a subsequent Join.
      if (current !== s) return endTracks(stream);
      s.stream = stream;
      if (!stream.getAudioTracks().length) return fail(s, 'Microphone required.');
      s.voiceOnly = !stream.getVideoTracks().length;
      for (const track of stream.getTracks()) {
        if (track.readyState === 'ended') return fail(s);
        track.onended = () => fail(s, 'Camera or microphone disconnected.');
        if (track.kind === 'audio') track.enabled = !s.muted;
      }
      s.camera = s.voiceOnly ? null : cameraControl(stream.getVideoTracks()[0], false, { floorTier: videoFloor });
      s.rxBudget = s.voiceOnly
        ? receiveOnlyControl(
            (tier) => {
              if (current === s && phase === 'live' && remote) {
                transmit({ kind: 'quality', id: s.id, to: remote.id, tier });
              }
            },
            { floorTier: videoFloor },
          )
        : null;
      localVideo.muted = true;
      localVideo.playsInline = true;
      localVideo.srcObject = stream;
      localVideo.play().catch(() => {});
      show(
        'waiting',
        s.voiceOnly
          ? 'Camera busy or unavailable — joined with voice only. Waiting for the other player.'
          : 'Preview only. Waiting for the other player to join.',
      );
      signal(s, 'ready');
      connect();
    } catch (error) {
      fail(s, captureErrorMessage(error));
    }
  }

  // Both peers must have clicked Join and acquired local devices. Match each
  // description to this exact pair of attempts. Ignore late or duplicate SDP.
  function receive(m) {
    if (closed || !Number.isSafeInteger(m?.id) || m.id <= 0) return;
    if (m.kind === 'invite' && m.id > lastRemote) {
      // Never carry consent over to a replacement call if a Leave was lost.
      if (remote && current) finish('idle', 'Video chat ended.', false);
      lastRemote = m.id;
      remote = { id: m.id, ready: false };
      if (!current) show('idle', 'The other player invited you to video chat.');
      return;
    }
    if (remote?.id !== m.id) return;
    if (m.kind === 'leave') {
      // A canceled prompt may have been sent before the other player even
      // received our Join. Don't cancel a new request crossing it in flight.
      if (current && !remote.ready && m.to !== current.id) {
        remote = null;
        return;
      }
      return finish('idle', 'The other player left video chat.', false);
    }
    if (m.kind === 'ready') {
      remote.ready = true;
      connect();
      return;
    }
    const s = current;
    if (!s?.pc || m.to !== s.id) return;
    if (m.kind === 'quality' && validTier(m.tier)) {
      s.remoteTier = m.tier;
      s.videoLink?.limit(m.tier);
      return;
    }
    if (m.kind !== 'description' || s.received) return;
    if (!validCallSdp(m.sdp, maxSdp)) return;
    s.received = true;
    void negotiate(s, { type: guest ? 'offer' : 'answer', sdp: m.sdp });
  }
  return {
    join,
    localTrack: () => current?.stream?.getVideoTracks()[0] ?? null,
    media() {
      if (phase !== 'live' || !current?.stream) return { live: false, participants: [] };
      const localSeat = guest ? 2 : 1;
      const remoteSeat = guest ? 1 : 2;
      const participants = [
        {
          seat: localSeat,
          local: true,
          name: nameOf?.(localSeat) || 'You',
          video: liveTrack(current.stream, 'video'),
          audio: liveTrack(current.stream, 'audio'),
          stream: current.stream,
          muted: !!current.muted,
        },
      ];
      if (current.incoming) {
        participants.push({
          seat: remoteSeat,
          local: false,
          name: nameOf?.(remoteSeat) || 'Player ' + remoteSeat,
          video: liveTrack(current.incoming, 'video'),
          audio: liveTrack(current.incoming, 'audio'),
          stream: current.incoming,
          muted: false,
        });
      }
      participants.sort((a, b) => a.seat - b.seat);
      return { live: true, split: 'rows', participants };
    },
    receive,
    play,
    mute(value) {
      if (!current) return;
      current.muted = !!value;
      current.stream?.getAudioTracks().forEach((t) => {
        t.enabled = !current.muted;
      });
      show();
    },
    observe(data, ms) {
      if (phase === 'live') {
        current?.camera?.observe(data, ms);
        current?.rxBudget?.observe(data, ms);
      }
    },
    stats() {
      const isLive = phase === 'live';
      const path = isLive ? current?.path : null;
      return {
        ...(current?.camera?.stats() ?? current?.rxBudget?.stats()),
        callDirect: isLive && path === 'direct' ? 1 : 0,
        callRelay: isLive && path === 'relay' ? 1 : 0,
        callUnknown: isLive && path !== 'direct' && path !== 'relay' ? 1 : 0,
        callLive: Number(isLive),
        callMuted: Number(!!current?.muted),
        callFaults: faults,
        ...counters,
      };
    },
    leave() {
      if (current) finish('idle', 'You left video chat.');
    },
    close() {
      if (closed) return;
      closed = true;
      finish('closed', 'Video chat ended.');
    },
  };
}
