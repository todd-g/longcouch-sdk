// Hosted matches have a fixed roster. Only the lobby can accept players.
// The call and pad channel stay up while the consoles load independently.
export const maxLead = 8;
export const maxAdaptiveLead = 24;
const rttBaselineMs = 25;
const frameMs = 1000 / 60;
const maxRttExtra = 12;
const maxJitterExtra = 8;
export function peerLeadBudget(peer, adaptive = true) {
  if (!adaptive) return maxLead;
  const rtt = Number.isFinite(peer.rttEnvelope) ? peer.rttEnvelope : peer.rttMs;
  const rttExtra =
    Number.isFinite(rtt) && rtt > rttBaselineMs ? Math.min(maxRttExtra, Math.ceil((rtt - rttBaselineMs) / frameMs)) : 0;
  const jitterExtra = Math.min(maxJitterExtra, Math.max(0, Math.floor(peer.jitterExtra || 0)));
  return Math.min(maxAdaptiveLead, maxLead + rttExtra + jitterExtra);
}
export function observePeerRtt(peer, rttMs) {
  if (!Number.isFinite(rttMs) || rttMs < 0) return;
  if (!Number.isFinite(peer.rttEnvelope)) peer.rttEnvelope = rttMs;
  else if (rttMs > peer.rttEnvelope) peer.rttEnvelope = peer.rttEnvelope * 0.3 + rttMs * 0.7;
  else peer.rttEnvelope = peer.rttEnvelope * 0.85 + rttMs * 0.15;
}
export function observePeerWait(peer, waitMs, at) {
  if (!peer || !Number.isFinite(at)) return;
  peer.lastWaitAt = at;
  peer.calmSince = at;
  // Only brief resolved waits show a live peer absorbing jitter or CPU spikes.
  // Prolonged stalls (>= 200 ms, e.g. backgrounded tabs) must keep the cap tight.
  if (waitMs > 0 && waitMs < 200 && (!Number.isFinite(peer.lastJitterBumpAt) || at - peer.lastJitterBumpAt >= 400)) {
    peer.jitterExtra = Math.min(maxJitterExtra, (peer.jitterExtra || 0) + 1);
    peer.lastJitterBumpAt = at;
  }
}
export function relaxPeerPace(peer, frame, at, adaptive = true) {
  if (!adaptive || !peer?.connected || !(peer.jitterExtra > 0)) return;
  const budget = peerLeadBudget(peer, true);
  const lead = Math.max(0, frame - peer.ackFrame);
  if ((peer.lastWaitAt !== undefined && at - peer.lastWaitAt < 12000) || lead > budget - 3) {
    peer.calmSince = at;
    return;
  }
  if (peer.calmSince === undefined) {
    peer.calmSince = at;
    return;
  }
  if (at - peer.calmSince >= 10000) {
    peer.jitterExtra = Math.max(0, peer.jitterExtra - 1);
    peer.calmSince = at;
  }
}
export function blockingSeat(peers, frame, adaptive = true) {
  for (const peer of peers) {
    if (!peer.connected) continue;
    const lead = frame - peer.ackFrame;
    if (lead >= maxLead && (!adaptive || lead >= peerLeadBudget(peer, true))) return peer.number;
  }
}
export function raceLobby(players) {
  const checked = new Set();
  const loaded = new Map();
  let expected = new Set(Array.from({ length: players }, (_, i) => i + 1));
  let phase = 'lobby';
  function check(seat, ok) {
    if (phase !== 'lobby' || !Number.isInteger(seat) || seat < 1 || seat > players) return;
    if (ok) checked.add(seat);
    else checked.delete(seat);
  }
  return {
    get phase() {
      return phase;
    },
    get ready() {
      return phase === 'lobby' && checked.size === players;
    },
    checked: () => [...checked],
    expected: () => [...expected],
    check,
    /** @param {number[]} [seats] */
    lock(seats) {
      if (phase !== 'lobby') return false;
      if (Array.isArray(seats)) {
        const valid = [...new Set(seats)].filter((s) => Number.isInteger(s) && s >= 1 && s <= players);
        if (!valid.length || !valid.includes(1)) return false;
        expected = new Set(valid);
      } else {
        expected = new Set(Array.from({ length: players }, (_, i) => i + 1));
      }
      phase = 'loading';
      return true;
    },
    // Compare the frame-four RAM image on every machine before the race clock runs.
    loaded(seat, digest) {
      if (phase !== 'loading' || loaded.has(seat) || !expected.has(seat)) return;
      if (!/^[0-9a-f]{64}$/.test(digest) || (loaded.size && ![...loaded.values()].includes(digest))) return 'drift';
      loaded.set(seat, digest);
      if (loaded.size === expected.size) {
        phase = 'racing';
        return 'go';
      }
      return 'waiting';
    },
  };
}

// The four neutral startup ticks can match even if one browser has an older
// driver that will apply every real control two ticks later, or if peers
// disagree on optional room cheats. Bind ordered timing and active cheat packs
// to the startup comparison before any seat gets a 'go'.
/** @param {string} memory
 * @param {number} [inputDelay]
 * @param {readonly string[] | null} [cheatIds]
 */
export async function startingDigest(memory, inputDelay = 2, cheatIds = null) {
  if (!/^[0-9a-f]{64}$/.test(memory)) throw Error('Invalid memory digest');
  const hasCheats = Array.isArray(cheatIds);
  if (inputDelay === 2 && !hasCheats) return memory;
  if (inputDelay !== 0 && inputDelay !== 2) throw Error('Unsupported controller timing');
  const parts = [];
  if (inputDelay === 0) parts.push('ordered-input-v1');
  if (hasCheats) {
    const tag = [...new Set(cheatIds.filter((id) => typeof id === 'string' && id.length > 0))].sort().join(',');
    parts.push('cheats-v1:' + tag);
  }
  parts.push(memory);
  const bytes = new TextEncoder().encode(parts.join('/'));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, '0')).join('');
}
