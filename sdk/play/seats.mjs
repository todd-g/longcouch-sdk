import { ZERO_INPUT as ZERO } from '../pad.ts';
import { botInput } from '../bots/practice.ts';
import { comparisons } from './metrics.mjs';
import { peerLeadBudget } from './lobby.mjs';

export function position(players, seat) {
  return (players === 4 ? ['top left', 'top right', 'bottom left', 'bottom right'] : ['top screen', 'bottom screen'])[
    seat - 1
  ];
}

// Each peer owns a cursor, a comparison journal and an input deadline.
// The hosted race also caps progress against each seat’s acknowledged frame.
export function seatState(number) {
  return {
    number,
    connected: false,
    live: false,
    joining: false,
    pad: ZERO,
    latchedButtons: 0,
    lastPad: -Infinity,
    ackFrame: 0,
    reader: 0,
    compare: comparisons(),
    activeTicks: 0,
    stale: 0,
  };
}
export function resetSeat(peer, connected, signatures) {
  Object.assign(peer, seatState(peer.number));
  peer.connected = connected;
  peer.rttMs = peer.rttEnvelope = peer.lead = peer.hz = peer.wasm = undefined;
  peer.jitterExtra = 0;
  peer.lastWaitAt = peer.lastJitterBumpAt = peer.calmSince = undefined;
  if (connected) for (const row of signatures.values()) peer.compare.record(0, ...row);
}

export function readGrid(local, peers, frame, now, practice = true) {
  const pads = [local];
  for (const peer of peers) {
    const slot = peer.number - 1;
    const latched = peer.latchedButtons || 0;
    peer.latchedButtons = 0;
    if (!peer.live) {
      pads[slot] = practice ? botInput('drive', slot, frame) : ZERO;
    } else if (now - peer.lastPad < 300) {
      pads[slot] =
        latched && (peer.pad.buttons & latched) !== latched
          ? { ...peer.pad, buttons: (peer.pad.buttons | latched) >>> 0 }
          : peer.pad;
    } else {
      pads[slot] = ZERO;
    }
  }
  return pads;
}
/** @param {(from: number, end: number) => Record<string, unknown> | undefined} [metadata] */
export function deliverFrames(peer, history, metadata) {
  if (!peer.connected) return;
  const head = history.length;
  for (let i = 0; i < 4 && peer.reader < head; i++) {
    const from = peer.reader;
    const rows = history.slice(from, from + 100);
    const sent = rows.length;
    const msg = metadata
      ? { ...metadata(from, from + sent), type: 'frames', from, head, rows }
      : { type: 'frames', from, head, rows };
    if (!peer.channel.send(msg)) break;
    peer.reader = from + sent;
  }
}

export function gridStats(peers, now, frame, adaptive = true) {
  const result = {
    connectedSeats: 1,
    sendKiB: 0,
    backlog: 0,
    compared: 0,
    fullChecks: 0,
    mismatches: 0,
    fullMismatch: 0,
  };
  /** @type {any} */
  const out = result;
  for (const p of peers) {
    const n = p.number;
    const liveNum = p.live ? 1 : 0;
    if (n === 2) out.p2Live = liveNum;
    else if (n === 3) out.p3Live = liveNum;
    else if (n === 4) out.p4Live = liveNum;
    else out['p' + n + 'Live'] = liveNum;
    if (!p.connected) continue;
    result.connectedSeats++;
    result.sendKiB += p.channel.queued;
    const backlog = frame - p.reader;
    if (backlog > result.backlog) result.backlog = backlog;
    const budget = peerLeadBudget(p, adaptive);
    out.leadBudget = Math.max(out.leadBudget ?? 0, budget);
    const c = p.compare.counts;
    result.compared += c.compared;
    result.fullChecks += c.fullChecks;
    result.mismatches += c.mismatches;
    result.fullMismatch += c.fullMismatch;
    if (c.firstMismatch !== undefined) {
      out.firstMismatch = Math.min(out.firstMismatch ?? Infinity, c.firstMismatch);
    }
    if (p.rttMs !== undefined) out.rttMs = Math.max(out.rttMs ?? 0, p.rttMs);
    if (p.lead !== undefined) out.lead = Math.max(out.lead ?? 0, p.lead);
    if (p.live) {
      const inputAgeMs = now - p.lastPad;
      out.inputAgeMs = Math.max(out.inputAgeMs ?? 0, inputAgeMs);
    }
    if (n === 2) {
      out.p2Ticks = p.activeTicks;
      out.p2Stale = p.stale;
      out.p2RttMs = p.rttMs;
      out.p2Lead = p.lead;
      out.p2Budget = budget;
      out.p2Checks = c.compared;
      out.p2Ram = c.fullChecks;
      out.p2FirstMismatch = c.firstMismatch;
    } else if (n === 3) {
      out.p3Ticks = p.activeTicks;
      out.p3Stale = p.stale;
      out.p3RttMs = p.rttMs;
      out.p3Lead = p.lead;
      out.p3Budget = budget;
      out.p3Checks = c.compared;
      out.p3Ram = c.fullChecks;
      out.p3FirstMismatch = c.firstMismatch;
    } else if (n === 4) {
      out.p4Ticks = p.activeTicks;
      out.p4Stale = p.stale;
      out.p4RttMs = p.rttMs;
      out.p4Lead = p.lead;
      out.p4Budget = budget;
      out.p4Checks = c.compared;
      out.p4Ram = c.fullChecks;
      out.p4FirstMismatch = c.firstMismatch;
    } else {
      const k = 'p' + n;
      out[k + 'Ticks'] = p.activeTicks;
      out[k + 'Stale'] = p.stale;
      out[k + 'RttMs'] = p.rttMs;
      out[k + 'Lead'] = p.lead;
      out[k + 'Budget'] = budget;
      out[k + 'Checks'] = c.compared;
      out[k + 'Ram'] = c.fullChecks;
      out[k + 'FirstMismatch'] = c.firstMismatch;
    }
  }
  return result;
}

// Keep the three-number racing format when the C stick is centered.
/** @returns {[number, number, number] | [number, number, number, number, number]} */
export const pack = (p) => (p.cx || p.cy ? [p.buttons, p.lx, p.ly, p.cx, p.cy] : [p.buttons, p.lx, p.ly]);
export const unpack = ([buttons, lx, ly, cx = 0, cy = 0]) => ({ buttons, lx, ly, cx, cy });
export const valid = (a) => {
  if (!Array.isArray(a)) return false;
  const len = a.length;
  if (len !== 3 && len !== 5) return false;
  const b = a[0];
  if (!Number.isInteger(b) || b < 0 || b >= 65536) return false;
  const lx = a[1];
  const ly = a[2];
  if (!Number.isInteger(lx) || lx < -83 || lx > 83 || !Number.isInteger(ly) || ly < -83 || ly > 83) return false;
  if (len === 5) {
    const cx = a[3];
    const cy = a[4];
    if (!Number.isInteger(cx) || cx < -83 || cx > 83 || !Number.isInteger(cy) || cy < -83 || cy > 83) return false;
  }
  return true;
};

// Absolute frame numbers stay stable on the wire. A locked room cannot add
// seats, so only unsent rows and the guest's unplayed backlog need to survive.
// Local late-join hosts keep the complete tape by never calling release().
const CHUNK_SHIFT = 9;
const CHUNK_SIZE = 1 << CHUNK_SHIFT;
const CHUNK_MASK = CHUNK_SIZE - 1;

export function inputHistory() {
  let first = 0,
    chunks = new Array(16),
    cMask = 15,
    cHead = 0,
    cTail = 0,
    headOff = 0,
    tailOff = 0,
    count = 0,
    headChunk = new Array(CHUNK_SIZE),
    tailChunk = headChunk;
  chunks[0] = headChunk;

  function appendChunk() {
    const nextTail = (cTail + 1) & cMask;
    if (nextTail === cHead) {
      const oldLen = chunks.length;
      const nextCap = oldLen << 1;
      const next = new Array(nextCap);
      for (let i = 0; i < oldLen; i++) next[i] = chunks[(cHead + i) & cMask];
      chunks = next;
      cMask = nextCap - 1;
      cHead = 0;
      cTail = oldLen;
    } else {
      cTail = nextTail;
    }
    tailChunk = new Array(CHUNK_SIZE);
    chunks[cTail] = tailChunk;
    tailOff = 0;
  }

  return {
    get first() {
      return first;
    },
    get length() {
      return first + count;
    },
    get retained() {
      return count;
    },
    push: /** @type {(...batch: any[]) => void} */ (
      function () {
        const n = arguments.length;
        if (n === 1) {
          if (tailOff === CHUNK_SIZE) appendChunk();
          tailChunk[tailOff++] = arguments[0];
          count++;
          return;
        }
        if (n === 0) return;
        let i = 0;
        while (i < n) {
          if (tailOff === CHUNK_SIZE) appendChunk();
          const avail = CHUNK_SIZE - tailOff;
          const take = n - i < avail ? n - i : avail;
          for (let j = 0; j < take; j++) tailChunk[tailOff + j] = arguments[i + j];
          tailOff += take;
          i += take;
        }
        count += n;
      }
    ),
    at(frame) {
      const idx = frame - first;
      if (idx < 0 || idx >= count || !Number.isInteger(idx)) return undefined;
      const absOff = headOff + idx;
      if (absOff < CHUNK_SIZE) return headChunk[absOff];
      return chunks[(cHead + (absOff >>> CHUNK_SHIFT)) & cMask][absOff & CHUNK_MASK];
    },
    slice(from, end) {
      if (from < first) throw Error('Input cursor behind retained history');
      const start = from - first;
      if (start >= count) return [];
      const stop = end === undefined ? 0 : Math.min(count, end - first);
      if (!(stop > start)) return [];
      const len = stop - start;
      const absStart = headOff + start;
      if (absStart + len <= CHUNK_SIZE) {
        if (len === 1) return [headChunk[absStart]];
        return headChunk.slice(absStart, absStart + len);
      }
      let cIdx = (cHead + (absStart >>> CHUNK_SHIFT)) & cMask;
      let off = absStart & CHUNK_MASK;
      if (len === 1) return [chunks[cIdx][off]];
      if (off + len <= CHUNK_SIZE) {
        return chunks[cIdx].slice(off, off + len);
      }
      const out = new Array(len);
      let copied = 0;
      while (copied < len) {
        const chunk = chunks[cIdx];
        const take = Math.min(len - copied, CHUNK_SIZE - off);
        for (let i = 0; i < take; i++) out[copied + i] = chunk[off + i];
        copied += take;
        cIdx = (cIdx + 1) & cMask;
        off = 0;
      }
      return out;
    },
    /** @param {number} consumed @param {Map<number, { connected: boolean, reader: number }>} [peers] */
    release(consumed, peers) {
      if (consumed - first < 60) return;
      if (peers) {
        if (Array.isArray(peers)) {
          for (let i = 0; i < peers.length; i++) {
            const peer = peers[i];
            if (peer.connected && peer.reader < consumed) consumed = peer.reader;
          }
        } else {
          for (const peer of peers.values()) {
            if (peer.connected && peer.reader < consumed) consumed = peer.reader;
          }
        }
      }
      const drop = consumed - first;
      if (drop < 60) return;
      first = consumed;
      if (drop >= count) {
        if (cHead === cTail) {
          for (let i = headOff; i < tailOff; i++) headChunk[i] = undefined;
          headOff = 0;
          tailOff = 0;
          count = 0;
          return;
        }
        let c = cHead;
        while (c !== cTail) {
          chunks[c] = undefined;
          c = (c + 1) & cMask;
        }
        chunks[cTail] = undefined;
        if (chunks.length > 32) {
          chunks = new Array(16);
          cMask = 15;
        }
        headChunk = new Array(CHUNK_SIZE);
        tailChunk = headChunk;
        chunks[0] = headChunk;
        cHead = 0;
        cTail = 0;
        headOff = 0;
        tailOff = 0;
        count = 0;
        return;
      }
      count -= drop;
      const nextOff = headOff + drop;
      const fullChunks = nextOff >>> CHUNK_SHIFT;
      if (fullChunks > 0) {
        for (let i = 0; i < fullChunks; i++) {
          chunks[cHead] = undefined;
          cHead = (cHead + 1) & cMask;
        }
        headChunk = chunks[cHead];
        headOff = nextOff & CHUNK_MASK;
        for (let i = 0; i < headOff; i++) headChunk[i] = undefined;
        const activeChunks = ((cTail - cHead) & cMask) + 1;
        if (chunks.length > 32 && activeChunks <= chunks.length >>> 2) {
          let nextCap = 16;
          while (nextCap < activeChunks * 2) nextCap <<= 1;
          const next = new Array(nextCap);
          for (let i = 0; i < activeChunks; i++) next[i] = chunks[(cHead + i) & cMask];
          chunks = next;
          cMask = nextCap - 1;
          cHead = 0;
          cTail = activeChunks - 1;
        }
      } else {
        for (let i = headOff; i < nextOff; i++) headChunk[i] = undefined;
        headOff = nextOff;
      }
    },
  };
}
