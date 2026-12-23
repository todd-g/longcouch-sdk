/**
 * Simple bots for the lab's spare ports: enough to get four-player menus and
 * matches going with one person at the keyboard. Each bot is a pure function
 * of (port, frame, seed), so a run with the same seed presses the same
 * buttons on the same frames, and stepping or pausing never changes them.
 */
import { ZERO_INPUT as ZERO, type PadInput } from '../pad.ts';
const N64_MAX = 83;

export type BotKind = 'none' | 'idle' | 'drive' | 'tap-a' | 'mash' | 'random';

export const BOTS: readonly { readonly kind: BotKind; readonly label: string }[] = [
  { kind: 'none', label: 'No bot' },
  { kind: 'idle', label: 'Idle' },
  { kind: 'drive', label: 'Drive: hold A, wander, back up' },
  { kind: 'tap-a', label: 'Tap A (menus)' },
  { kind: 'mash', label: 'Mash A/B/Z' },
  { kind: 'random', label: 'Random' },
];

export const isBotKind = (v: unknown): v is BotKind => BOTS.some((b) => b.kind === v);

const A = 1 << 0;
const B = 1 << 1;
const L = 1 << 10;
const R = 1 << 11;
const Z = 1 << 12;

/** The drive bot backs up for the last REVERSE_FRAMES of every DRIVE_CYCLE. */
export const DRIVE_CYCLE = 720;
export const REVERSE_FRAMES = 90;

/** A number in [0, 1) from three integers (a small integer hash, not crypto). */
export const noise = (seed: number, port: number, k: number): number => {
  let h = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(port + 1, 0xc2b2ae35) ^ Math.imul(k, 0x27d4eb2f);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 0x100000000;
};

const MASH_BUTTONS = [A, B, Z] as const;

/** Steering that drifts smoothly between random targets, about every 1.5 s. */
const wander = (seed: number, port: number, frame: number, amplitude: number): number => {
  const period = 90;
  const k = Math.floor(frame / period);
  const t = (frame % period) / period;
  const a0 = (noise(seed, port, k) * 2 - 1) * amplitude;
  const a1 = (noise(seed, port, k + 1) * 2 - 1) * amplitude;
  const ease = (1 - Math.cos(Math.PI * t)) / 2;
  return Math.round(a0 + (a1 - a0) * ease);
};

/** What `kind` presses on `port` at `frame`. 'none' and 'idle' press nothing. */
export const botInput = (kind: BotKind, port: number, frame: number, seed = 0): PadInput => {
  const f = Math.max(0, Math.floor(frame));
  switch (kind) {
    case 'drive': {
      // Gas and gentle wander, but every 12 s back up for 1.5 s with the
      // wheel turned, so a kart that wandered into a wall gets off it.
      const t = f % DRIVE_CYCLE;
      if (t >= DRIVE_CYCLE - REVERSE_FRAMES) {
        const dir = noise(seed ^ 0x77, port, Math.floor(f / DRIVE_CYCLE)) < 0.5 ? -1 : 1;
        return { buttons: B, lx: dir * N64_MAX, ly: 0, cx: 0, cy: 0 };
      }
      return { buttons: A, lx: wander(seed, port, f, 40), ly: 0, cx: 0, cy: 0 };
    }
    case 'tap-a': {
      // A for 4 frames each 3/4 s, staggered by port so presses don't line up.
      const phase = (f + port * 11) % 45;
      return phase < 4 ? { buttons: A, lx: 0, ly: 0, cx: 0, cy: 0 } : ZERO;
    }
    case 'mash': {
      // Press one of A, B, Z for 4 frames, let go for 4.
      const k = Math.floor(f / 8);
      if (f % 8 >= 4) return ZERO;
      const pick = MASH_BUTTONS[Math.floor(noise(seed, port, k) * 3)] ?? A;
      return { buttons: pick, lx: 0, ly: 0, cx: 0, cy: 0 };
    }
    case 'random': {
      // Buttons change every 9 frames and the stick every 14, so the hand
      // shifts at an uneven, human-ish cadence. Never Start (it pauses).
      const bBase = Math.floor(f / 9) * 8;
      const sBase = Math.floor(f / 14) * 4;
      const sSeed = seed ^ 0x51ed;
      let buttons = 0;
      if (noise(seed, port, bBase) < 0.5) buttons |= A;
      if (noise(seed, port, bBase + 1) < 0.3) buttons |= B;
      if (noise(seed, port, bBase + 2) < 0.2) buttons |= Z;
      if (noise(seed, port, bBase + 3) < 0.1) buttons |= R;
      if (noise(seed, port, bBase + 4) < 0.05) buttons |= L;
      const stick = noise(sSeed, port, sBase) < 0.7;
      return {
        buttons,
        lx: stick ? Math.round((noise(sSeed, port, sBase + 1) * 2 - 1) * N64_MAX) : 0,
        ly: stick ? Math.round((noise(sSeed, port, sBase + 2) * 2 - 1) * N64_MAX) : 0,
        cx: 0,
        cy: 0,
      };
    }
    default:
      return ZERO;
  }
};
