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
  for (let i = 0; i < 4 && peer.reader < history.length; i++) {
    const rows = history.slice(peer.reader, peer.reader + 100);
    const extra = metadata?.(peer.reader, peer.reader + rows.length);
    if (!peer.channel.send({ ...extra, type: 'frames', from: peer.reader, head: history.length, rows })) break;
    peer.reader += rows.length;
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
  for (const p of peers) {
    const k = 'p' + p.number;
    result[k + 'Live'] = Number(p.live);
    if (!p.connected) continue;
    result.connectedSeats++;
    result.sendKiB += p.channel.queued;
    result.backlog = Math.max(result.backlog, frame - p.reader);
    const budget = peerLeadBudget(p, adaptive);
    result.leadBudget = Math.max(result.leadBudget ?? 0, budget);
    const c = p.compare.counts;
    for (const key of ['compared', 'fullChecks', 'mismatches', 'fullMismatch']) result[key] += c[key];
    if (c.firstMismatch !== undefined)
      result.firstMismatch = Math.min(result.firstMismatch ?? Infinity, c.firstMismatch);
    for (const [key, value] of [
      ['rttMs', p.rttMs],
      ['lead', p.lead],
      ['inputAgeMs', p.live ? now - p.lastPad : undefined],
    ]) {
      if (value !== undefined) result[key] = Math.max(result[key] ?? 0, value);
    }
    Object.assign(result, {
      [k + 'Ticks']: p.activeTicks,
      [k + 'Stale']: p.stale,
      [k + 'RttMs']: p.rttMs,
      [k + 'Lead']: p.lead,
      [k + 'Budget']: budget,
      [k + 'Checks']: c.compared,
      [k + 'Ram']: c.fullChecks,
      [k + 'FirstMismatch']: c.firstMismatch,
    });
  }
  return result;
}

// Keep the three-number racing format when the C stick is centered.
/** @returns {[number, number, number] | [number, number, number, number, number]} */
export const pack = (p) => (p.cx || p.cy ? [p.buttons, p.lx, p.ly, p.cx, p.cy] : [p.buttons, p.lx, p.ly]);
export const unpack = ([buttons, lx, ly, cx = 0, cy = 0]) => ({ buttons, lx, ly, cx, cy });
export const valid = (a) =>
  Array.isArray(a) &&
  (a.length === 3 || a.length === 5) &&
  a.every((n, i) => Number.isInteger(n) && (i === 0 ? n >= 0 && n < 65536 : Math.abs(n) <= 83));

// Absolute frame numbers stay stable on the wire. A locked room cannot add
// seats, so only unsent rows and the guest's unplayed backlog need to survive.
// Local late-join hosts keep the complete tape by never calling release().
export function inputHistory() {
  let first = 0,
    rows = [];
  return {
    get first() {
      return first;
    },
    get length() {
      return first + rows.length;
    },
    get retained() {
      return rows.length;
    },
    push(...batch) {
      rows.push(...batch);
    },
    at(frame) {
      return rows[frame - first];
    },
    slice(from, end) {
      if (from < first) throw Error('Input cursor behind retained history');
      return rows.slice(from - first, end - first);
    },
    /** @param {number} consumed @param {Map<number, { connected: boolean, reader: number }>} [peers] */
    release(consumed, peers) {
      if (consumed - first < 60) return;
      if (peers)
        for (const peer of peers.values()) {
          if (peer.connected) consumed = Math.min(consumed, peer.reader);
        }
      if (consumed - first < 60) return;
      rows = rows.slice(consumed - first);
      first = consumed;
    },
  };
}
