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
  const env = peer.rttEnvelope;
  const rtt = Number.isFinite(env) ? env : peer.rttMs;
  const rttExtra =
    rtt > rttBaselineMs && Number.isFinite(rtt)
      ? Math.min(maxRttExtra, Math.ceil((rtt - rttBaselineMs) / frameMs))
      : 0;
  const rawJitter = peer.jitterExtra;
  const jitterExtra = rawJitter > 0 ? (rawJitter >= maxJitterExtra ? maxJitterExtra : Math.floor(rawJitter)) : 0;
  const total = maxLead + rttExtra + jitterExtra;
  return total < maxAdaptiveLead ? total : maxAdaptiveLead;
}
export function observePeerRtt(peer, rttMs) {
  if (!Number.isFinite(rttMs) || rttMs < 0) return;
  const env = peer.rttEnvelope;
  if (!Number.isFinite(env)) peer.rttEnvelope = rttMs;
  else if (rttMs > env) peer.rttEnvelope = env * 0.3 + rttMs * 0.7;
  else peer.rttEnvelope = env * 0.85 + rttMs * 0.15;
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
  const lead = frame > peer.ackFrame ? frame - peer.ackFrame : 0;
  if ((peer.lastWaitAt !== undefined && at - peer.lastWaitAt < 12000) || lead > budget - 3) {
    peer.calmSince = at;
    return;
  }
  if (peer.calmSince === undefined) {
    peer.calmSince = at;
    return;
  }
  if (at - peer.calmSince >= 10000) {
    peer.jitterExtra = peer.jitterExtra > 1 ? peer.jitterExtra - 1 : 0;
    peer.calmSince = at;
  }
}
const TEXT_ENCODER = new TextEncoder();
const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));

function isHex64(s) {
  if (typeof s !== 'string' || s.length !== 64) return false;
  for (let i = 0; i < 64; i++) {
    const c = s.charCodeAt(i);
    if (((c - 48) >>> 0) > 9 && ((c - 97) >>> 0) > 5) return false;
  }
  return true;
}

export function blockingSeat(peers, frame, adaptive = true) {
  if (Array.isArray(peers)) {
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (!peer.connected) continue;
      const lead = frame - peer.ackFrame;
      if (lead >= maxLead) {
        if (!adaptive || lead >= maxAdaptiveLead || lead >= peerLeadBudget(peer, true)) return peer.number;
      }
    }
    return undefined;
  }
  for (const peer of peers) {
    if (!peer.connected) continue;
    const lead = frame - peer.ackFrame;
    if (lead >= maxLead) {
      if (!adaptive || lead >= maxAdaptiveLead || lead >= peerLeadBudget(peer, true)) return peer.number;
    }
  }
}

export function raceLobby(players) {
  if (typeof players === 'number' && (players | 0) === players && players >= 0 && players <= 30) {
    let phase = 'lobby';
    let firstDigest = null;
    let checkedMask = 0;
    const checkedOrder = [];
    let expectedMask = players === 0 ? 0 : ((1 << players) - 1) << 1;
    let expectedCount = players;
    /** @type {number[] | null} */
    let expectedOrder = null;
    let loadedMask = 0;
    let loadedCount = 0;

    return {
      get phase() {
        return phase;
      },
      get ready() {
        return phase === 'lobby' && checkedOrder.length === players;
      },
      checked: () => checkedOrder.slice(),
      expected: () => {
        if (expectedOrder !== null) return expectedOrder.slice();
        const out = new Array(players);
        for (let i = 0; i < players; i++) out[i] = i + 1;
        return out;
      },
      check(seat, ok) {
        if (phase !== 'lobby' || typeof seat !== 'number' || (seat | 0) !== seat || seat < 1 || seat > players) return;
        const bit = 1 << seat;
        if (ok) {
          if ((checkedMask & bit) === 0) {
            checkedMask |= bit;
            checkedOrder.push(seat);
          }
        } else if ((checkedMask & bit) !== 0) {
          checkedMask &= ~bit;
          const idx = checkedOrder.indexOf(seat);
          if (idx !== -1) checkedOrder.splice(idx, 1);
        }
      },
      /** @param {number[]} [seats] */
      lock(seats) {
        if (phase !== 'lobby') return false;
        if (Array.isArray(seats)) {
          let nextMask = 0;
          const nextOrder = [];
          for (let i = 0; i < seats.length; i++) {
            const s = seats[i];
            if (typeof s === 'number' && (s | 0) === s && s >= 1 && s <= players) {
              const bit = 1 << s;
              if ((nextMask & bit) === 0) {
                nextMask |= bit;
                nextOrder.push(s);
              }
            }
          }
          if (nextOrder.length === 0 || (nextMask & 2) === 0) return false;
          expectedMask = nextMask;
          expectedCount = nextOrder.length;
          expectedOrder = nextOrder;
        }
        phase = 'loading';
        return true;
      },
      // Compare the frame-four RAM image on every machine before the race clock runs.
      loaded(seat, digest) {
        if (phase !== 'loading' || typeof seat !== 'number' || (seat | 0) !== seat || seat < 1 || seat > players)
          return;
        const bit = 1 << seat;
        if ((expectedMask & bit) === 0 || (loadedMask & bit) !== 0) return;
        if (firstDigest !== null) {
          if (digest !== firstDigest) return 'drift';
        } else {
          if (!isHex64(digest)) return 'drift';
          firstDigest = digest;
        }
        loadedMask |= bit;
        loadedCount++;
        if (loadedCount === expectedCount) {
          phase = 'racing';
          return 'go';
        }
        return 'waiting';
      },
    };
  }
  let phase = 'lobby';
  let firstDigest = null;

  const checked = new Set();
  const loadedSet = new Set();
  let expected = new Set();
  for (let i = 1; i <= players; i++) expected.add(i);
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
        const nextExpected = new Set();
        for (let i = 0; i < seats.length; i++) {
          const s = seats[i];
          if (Number.isInteger(s) && s >= 1 && s <= players) nextExpected.add(s);
        }
        if (!nextExpected.size || !nextExpected.has(1)) return false;
        expected = nextExpected;
      }
      phase = 'loading';
      return true;
    },
    // Compare the frame-four RAM image on every machine before the race clock runs.
    loaded(seat, digest) {
      if (phase !== 'loading' || !expected.has(seat)) return;
      if (loadedSet.has(seat)) return;
      if (firstDigest !== null) {
        if (digest !== firstDigest) return 'drift';
      } else {
        if (!isHex64(digest)) return 'drift';
        firstDigest = digest;
      }
      loadedSet.add(seat);
      if (loadedSet.size === expected.size) {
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
  if (!isHex64(memory)) throw Error('Invalid memory digest');
  const hasCheats = Array.isArray(cheatIds);
  if (inputDelay === 2 && !hasCheats) return memory;
  if (inputDelay !== 0 && inputDelay !== 2) throw Error('Unsupported controller timing');
  const parts = [];
  if (inputDelay === 0) parts.push('ordered-input-v1');
  if (hasCheats) {
    const unique = new Set();
    for (let i = 0; i < cheatIds.length; i++) {
      const id = cheatIds[i];
      if (typeof id === 'string' && id.length > 0) unique.add(id);
    }
    const tag = [...unique].sort().join(',');
    parts.push('cheats-v1:' + tag);
  }
  parts.push(memory);
  const bytes = TEXT_ENCODER.encode(parts.join('/'));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(hash);
  let hex = '';
  for (let i = 0; i < view.length; i++) hex += HEX_BYTE[view[i]];
  return hex;
}
