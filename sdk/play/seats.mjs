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
    rttMs: undefined,
    rttEnvelope: undefined,
    lead: undefined,
    hz: undefined,
    wasm: undefined,
    jitterExtra: 0,
    lastWaitAt: undefined,
    lastJitterBumpAt: undefined,
    calmSince: undefined,
  };
}
export function resetSeat(peer, connected, signatures) {
  Object.assign(peer, seatState(peer.number));
  peer.connected = connected;
  if (connected) for (const row of signatures.values()) peer.compare.record(0, ...row);
}

function resolvePeerPad(peer, slot, frame, now, practice) {
  const latched = peer.latchedButtons || 0;
  peer.latchedButtons = 0;
  if (!peer.live) {
    return practice ? botInput('drive', slot, frame) : ZERO;
  }
  if (now - peer.lastPad < 300) {
    const pad = peer.pad;
    return latched && (pad.buttons & latched) !== latched
      ? { buttons: (pad.buttons | latched) >>> 0, lx: pad.lx, ly: pad.ly, cx: pad.cx, cy: pad.cy }
      : pad;
  }
  return ZERO;
}

export function readGrid(local, peers, frame, now, practice = true) {
  if (Array.isArray(peers)) {
    const len = peers.length;
    if (len === 3) {
      const p0 = peers[0];
      const p1 = peers[1];
      const p2 = peers[2];
      const s0 = p0.number - 1;
      const s1 = p1.number - 1;
      const s2 = p2.number - 1;
      if (
        s0 >= 1 &&
        s0 <= 3 &&
        s1 >= 1 &&
        s1 <= 3 &&
        s2 >= 1 &&
        s2 <= 3 &&
        ((1 << s0) | (1 << s1) | (1 << s2)) === 14
      ) {
        const pads = [local, ZERO, ZERO, ZERO];
        pads[s0] = resolvePeerPad(p0, s0, frame, now, practice);
        pads[s1] = resolvePeerPad(p1, s1, frame, now, practice);
        pads[s2] = resolvePeerPad(p2, s2, frame, now, practice);
        return pads;
      }
    } else if (len === 1) {
      const p0 = peers[0];
      if (p0.number === 2) {
        return [local, resolvePeerPad(p0, 1, frame, now, practice)];
      }
    }
    const pads = [local];
    for (let i = 0; i < len; i++) {
      const peer = peers[i];
      const slot = peer.number - 1;
      pads[slot] = resolvePeerPad(peer, slot, frame, now, practice);
    }
    return pads;
  }
  const pads = [local];
  for (const peer of peers) {
    const slot = peer.number - 1;
    pads[slot] = resolvePeerPad(peer, slot, frame, now, practice);
  }
  return pads;
}
function deliverPlainFrames(peer, history, metadata) {
  let from = peer.reader;
  const head = history.length;
  if (from >= head) return;
  const channel = peer.channel;
  for (let i = 0; i < 4 && from < head; i++) {
    const rows = history.slice(from, from + 100);
    const sent = rows.length;
    const msg = metadata
      ? { ...metadata(from, from + sent), type: 'frames', from, head, rows }
      : { type: 'frames', from, head, rows };
    if (!channel.send(msg)) break;
    from += sent;
    peer.reader = from;
  }
}

function sliceHistoryRange(h, start, len) {
  const absStart = h._headOff + start;
  if (absStart + len <= CHUNK_SIZE) {
    if (len === 1) return [h._headChunk[absStart]];
    return h._headChunk.slice(absStart, absStart + len);
  }
  let cIdx = (h._cHead + (absStart >>> CHUNK_SHIFT)) & h._cMask;
  let off = absStart & CHUNK_MASK;
  const chunks = h._chunks;
  if (len === 1) return [chunks[cIdx][off]];
  if (off + len <= CHUNK_SIZE) {
    return chunks[cIdx].slice(off, off + len);
  }
  const out = new Array(len);
  const cMask = h._cMask;
  let copied = 0;
  while (copied < len) {
    const chunk = chunks[cIdx];
    const rem = len - copied;
    const avail = CHUNK_SIZE - off;
    const take = rem < avail ? rem : avail;
    for (let i = 0; i < take; i++) out[copied + i] = chunk[off + i];
    copied += take;
    cIdx = (cIdx + 1) & cMask;
    off = 0;
  }
  return out;
}

/** @param {(from: number, end: number) => Record<string, unknown> | undefined} [metadata] */
export function deliverFrames(peer, history, metadata) {
  if (!peer.connected) return;
  if (!(history instanceof InputHistory)) {
    deliverPlainFrames(peer, history, metadata);
    return;
  }
  let from = peer.reader;
  const first = history._first;
  const head = first + history._count;
  if (from >= head) return;
  if (from < first) throw Error('Input cursor behind retained history');
  const channel = peer.channel;
  for (let i = 0; i < 4 && from < head; i++) {
    const avail = head - from;
    let sent;
    let rows;
    if (avail === 1) {
      sent = 1;
      const absOff = history._headOff + (from - first);
      rows = [
        absOff < CHUNK_SIZE
          ? history._headChunk[absOff]
          : history._chunks[(history._cHead + (absOff >>> CHUNK_SHIFT)) & history._cMask][absOff & CHUNK_MASK],
      ];
    } else {
      sent = avail < 100 ? avail : 100;
      rows = history._sliceBatch(from - first, sent);
    }
    const msg = metadata
      ? { ...metadata(from, from + sent), type: 'frames', from, head, rows }
      : { type: 'frames', from, head, rows };
    if (!channel.send(msg)) break;
    from += sent;
    peer.reader = from;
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
  const list = Array.isArray(peers) ? peers : [...peers];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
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
    if (out.leadBudget === undefined || budget > out.leadBudget) out.leadBudget = budget;
    const c = p.compare.counts;
    result.compared += c.compared;
    result.fullChecks += c.fullChecks;
    result.mismatches += c.mismatches;
    result.fullMismatch += c.fullMismatch;
    if (c.firstMismatch !== undefined) {
      if (out.firstMismatch === undefined || c.firstMismatch < out.firstMismatch) {
        out.firstMismatch = c.firstMismatch;
      }
    }
    if (p.rttMs !== undefined && (out.rttMs === undefined || p.rttMs > out.rttMs)) out.rttMs = p.rttMs;
    if (p.lead !== undefined && (out.lead === undefined || p.lead > out.lead)) out.lead = p.lead;
    if (p.live) {
      const inputAgeMs = now - p.lastPad;
      if (out.inputAgeMs === undefined || inputAgeMs > out.inputAgeMs) out.inputAgeMs = inputAgeMs;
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
export const unpack = (a) => {
  if (a.length > 3) {
    const cx = a[3];
    const cy = a[4];
    return { buttons: a[0], lx: a[1], ly: a[2], cx: cx === undefined ? 0 : cx, cy: cy === undefined ? 0 : cy };
  }
  return { buttons: a[0], lx: a[1], ly: a[2], cx: 0, cy: 0 };
};
export const valid = (a) => {
  if (!Array.isArray(a)) return false;
  const len = a.length;
  if (len !== 3 && len !== 5) return false;
  const b = a[0];
  if (typeof b !== 'number' || (b & 0xffff) !== b) return false;
  const lx = a[1];
  const ly = a[2];
  if (typeof lx !== 'number' || (lx | 0) !== lx || lx < -83 || lx > 83 || typeof ly !== 'number' || (ly | 0) !== ly || ly < -83 || ly > 83) return false;
  if (len === 5) {
    const cx = a[3];
    const cy = a[4];
    if (typeof cx !== 'number' || (cx | 0) !== cx || cx < -83 || cx > 83 || typeof cy !== 'number' || (cy | 0) !== cy || cy < -83 || cy > 83) return false;
  }
  return true;
};

// Absolute frame numbers stay stable on the wire. A locked room cannot add
// seats, so only unsent rows and the guest's unplayed backlog need to survive.
// Local late-join hosts keep the complete tape by never calling release().
const CHUNK_SHIFT = 9;
const CHUNK_SIZE = 1 << CHUNK_SHIFT;
const CHUNK_MASK = CHUNK_SIZE - 1;

class InputHistory {
  constructor() {
    this._first = 0;
    this._chunks = new Array(16);
    this._cMask = 15;
    this._cHead = 0;
    this._cTail = 0;
    this._headOff = 0;
    this._tailOff = 0;
    this._count = 0;
    this._headChunk = new Array(CHUNK_SIZE);
    this._tailChunk = this._headChunk;
    this._chunks[0] = this._headChunk;
    this._sliceBatch = (start, len) => sliceHistoryRange(this, start, len);
  }

  get first() {
    return this._first;
  }

  get length() {
    return this._first + this._count;
  }

  get retained() {
    return this._count;
  }

  _appendChunk() {
    const cMask = this._cMask;
    const nextTail = (this._cTail + 1) & cMask;
    if (nextTail === this._cHead) {
      const chunks = this._chunks;
      const oldLen = chunks.length;
      const nextCap = oldLen << 1;
      const next = new Array(nextCap);
      const cHead = this._cHead;
      for (let i = 0; i < oldLen; i++) next[i] = chunks[(cHead + i) & cMask];
      this._chunks = next;
      this._cMask = nextCap - 1;
      this._cHead = 0;
      this._cTail = oldLen;
    } else {
      this._cTail = nextTail;
    }
    const nextChunk = new Array(CHUNK_SIZE);
    this._tailChunk = nextChunk;
    this._chunks[this._cTail] = nextChunk;
    this._tailOff = 0;
  }

  /** @param {...any} _batch */
  push() {
    const n = arguments.length;
    if (n === 1) {
      if (this._tailOff === CHUNK_SIZE) this._appendChunk();
      this._tailChunk[this._tailOff++] = arguments[0];
      this._count++;
      return;
    }
    if (n === 0) return;
    let i = 0;
    while (i < n) {
      if (this._tailOff === CHUNK_SIZE) this._appendChunk();
      const tailOff = this._tailOff;
      const tailChunk = this._tailChunk;
      const avail = CHUNK_SIZE - tailOff;
      const take = n - i < avail ? n - i : avail;
      for (let j = 0; j < take; j++) tailChunk[tailOff + j] = arguments[i + j];
      this._tailOff = tailOff + take;
      i += take;
    }
    this._count += n;
  }

  at(frame) {
    const idx = frame - this._first;
    if (idx < 0 || idx >= this._count || (idx | 0) !== idx) return undefined;
    const absOff = this._headOff + idx;
    if (absOff < CHUNK_SIZE) return this._headChunk[absOff];
    return this._chunks[(this._cHead + (absOff >>> CHUNK_SHIFT)) & this._cMask][absOff & CHUNK_MASK];
  }

  _sliceRange(start, len) {
    return sliceHistoryRange(this, start, len);
  }

  slice(from, end) {
    const first = this._first;
    if (from < first) throw Error('Input cursor behind retained history');
    const start = from - first;
    const count = this._count;
    if (start >= count) return [];
    const stop = end === undefined ? 0 : Math.min(count, end - first);
    if (!(stop > start)) return [];
    return this._sliceRange(start, stop - start);
  }

  _clearAll() {
    if (this._cHead === this._cTail) {
      const hc = this._headChunk;
      const tailOff = this._tailOff;
      for (let i = this._headOff; i < tailOff; i++) hc[i] = undefined;
      this._headOff = 0;
      this._tailOff = 0;
      this._count = 0;
      return;
    }
    const chunks = this._chunks;
    const cMask = this._cMask;
    let c = this._cHead;
    const cTail = this._cTail;
    while (c !== cTail) {
      chunks[c] = undefined;
      c = (c + 1) & cMask;
    }
    chunks[cTail] = undefined;
    if (chunks.length > 32) {
      this._chunks = new Array(16);
      this._cMask = 15;
    }
    const hc = new Array(CHUNK_SIZE);
    this._headChunk = hc;
    this._tailChunk = hc;
    this._chunks[0] = hc;
    this._cHead = 0;
    this._cTail = 0;
    this._headOff = 0;
    this._tailOff = 0;
    this._count = 0;
  }

  _shrinkChunks(activeChunks) {
    const chunks = this._chunks;
    const cHead = this._cHead;
    const cMask = this._cMask;
    let nextCap = 16;
    while (nextCap < activeChunks * 2) nextCap <<= 1;
    const next = new Array(nextCap);
    for (let i = 0; i < activeChunks; i++) next[i] = chunks[(cHead + i) & cMask];
    this._chunks = next;
    this._cMask = nextCap - 1;
    this._cHead = 0;
    this._cTail = activeChunks - 1;
  }

  /** @param {number} consumed @param {Map<number, { connected: boolean, reader: number }> | Array<{ connected: boolean, reader: number }>} [peers] */
  release(consumed, peers) {
    const first = this._first;
    const minConsumed = first + 60;
    if (consumed < minConsumed) return;
    if (peers !== undefined) {
      if (Array.isArray(peers)) {
        for (let i = 0; i < peers.length; i++) {
          const peer = peers[i];
          if (peer.connected && peer.reader < consumed) {
            consumed = peer.reader;
            if (consumed < minConsumed) return;
          }
        }
      } else {
        for (const peer of peers.values()) {
          if (peer.connected && peer.reader < consumed) {
            consumed = peer.reader;
            if (consumed < minConsumed) return;
          }
        }
      }
    }
    const drop = consumed - first;
    this._first = consumed;
    if (drop >= this._count) {
      this._clearAll();
      return;
    }
    this._count -= drop;
    const nextOff = this._headOff + drop;
    const fullChunks = nextOff >>> CHUNK_SHIFT;
    if (fullChunks > 0) {
      const chunks = this._chunks;
      const cMask = this._cMask;
      let cHead = this._cHead;
      for (let i = 0; i < fullChunks; i++) {
        chunks[cHead] = undefined;
        cHead = (cHead + 1) & cMask;
      }
      this._cHead = cHead;
      const hc = chunks[cHead];
      this._headChunk = hc;
      const headOff = nextOff & CHUNK_MASK;
      this._headOff = headOff;
      for (let i = 0; i < headOff; i++) hc[i] = undefined;
      const activeChunks = ((this._cTail - cHead) & cMask) + 1;
      if (chunks.length > 32 && activeChunks <= chunks.length >>> 2) {
        this._shrinkChunks(activeChunks);
      }
    } else {
      const hc = this._headChunk;
      for (let i = this._headOff; i < nextOff; i++) hc[i] = undefined;
      this._headOff = nextOff;
    }
  }
}

// Keep one inert instance with stabilized mutable fields so V8 retains InputHistory's
// hidden class across major GCs and avoids mid-catchup const-field or cross-chunk deopts.
const _inputHistoryAnchor = new InputHistory();
_inputHistoryAnchor._first = 1;
_inputHistoryAnchor._chunks = new Array(16);
_inputHistoryAnchor._cMask = 15;
_inputHistoryAnchor._cHead = 0;
_inputHistoryAnchor._cTail = 1;
_inputHistoryAnchor._headOff = CHUNK_SIZE - 1;
_inputHistoryAnchor._tailOff = 1;
_inputHistoryAnchor._count = 2;
_inputHistoryAnchor._headChunk = new Array(CHUNK_SIZE);
_inputHistoryAnchor._tailChunk = new Array(CHUNK_SIZE);
_inputHistoryAnchor._chunks[0] = _inputHistoryAnchor._headChunk;
_inputHistoryAnchor._chunks[1] = _inputHistoryAnchor._tailChunk;
_inputHistoryAnchor._sliceRange(0, 2);
_inputHistoryAnchor._cMask = 31;
_inputHistoryAnchor._cHead = 1;
_inputHistoryAnchor._chunks[0] = undefined;
_inputHistoryAnchor._chunks[1] = undefined;

export function inputHistory() {
  // Retain the pre-warmed hidden-class anchor via factory closure (zero hot-path branches).
  if (_inputHistoryAnchor._count < 0) return _inputHistoryAnchor;
  return new InputHistory();
}
