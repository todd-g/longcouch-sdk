/**
 * Typed, read-only views of N64 RDRAM for the result readers.
 *
 * The engine hands us `read32`: one aligned big-endian word at an N64 virtual
 * address (0x80xxxxxx), or null when RDRAM isn't mapped. Everything here is
 * built on that one call, so a reader can never write to the game.
 */

/** One aligned big-endian RDRAM word, or null when RDRAM isn't readable. */
export type Read32 = (addr: number) => number | null;

/** Thrown when a word can't be read; the observer skips that poll. */
export class Unreadable extends Error {
  readonly addr: number;
  constructor(addr: number) {
    super(`RDRAM unreadable at 0x${(addr >>> 0).toString(16)}`);
    this.addr = addr;
  }
}

export interface Mem {
  readonly u8: (addr: number) => number;
  readonly s8: (addr: number) => number;
  readonly u16: (addr: number) => number;
  readonly s16: (addr: number) => number;
  readonly u32: (addr: number) => number;
  readonly s32: (addr: number) => number;
  /** A pointer into RDRAM (KSEG0, word aligned), or null for anything else. */
  readonly ptr: (addr: number) => number | null;
}

/** True for a word-aligned KSEG0 address inside the 8 MiB of RDRAM. */
export const isRdramPointer = (p: number): boolean => p >= 0x80000000 && p < 0x80800000 && (p & 3) === 0;

/**
 * Lightweight per-poll Mem wrapper with a single own field (`u32`) and lazy
 * prototype getters for the remaining accessors. Guarantees distinct object
 * identity per poll (safe for WeakMap caches and post-poll reads), zero
 * double-hop on `u32`, and full support for unbound destructured calls.
 */
class FastMem implements Mem {
  readonly u32: (addr: number) => number;
  constructor(u32: (addr: number) => number) {
    this.u32 = u32;
  }
  get u8(): (addr: number) => number {
    const w = this.u32;
    return (addr: number) => (w(addr) >>> (24 - 8 * (addr & 3))) & 0xff;
  }
  get s8(): (addr: number) => number {
    const w = this.u32;
    return (addr: number) => (((w(addr) >>> (24 - 8 * (addr & 3))) & 0xff) << 24) >> 24;
  }
  get u16(): (addr: number) => number {
    const w = this.u32;
    return (addr: number) => (w(addr) >>> (addr & 2 ? 0 : 16)) & 0xffff;
  }
  get s16(): (addr: number) => number {
    const w = this.u32;
    return (addr: number) => (((w(addr) >>> (addr & 2 ? 0 : 16)) & 0xffff) << 16) >> 16;
  }
  get s32(): (addr: number) => number {
    const w = this.u32;
    return (addr: number) => w(addr) | 0;
  }
  get ptr(): (addr: number) => number | null {
    const w = this === _fastMemAnchor ? _fastMemAnchor.u32 : this.u32;
    return (addr: number) => {
      const p = w(addr);
      return isRdramPointer(p) ? p : null;
    };
  }
}

// Keep one inert instance alive so V8 retains FastMem's hidden class across major GCs.
const _fastMemAnchor = new FastMem(() => 0);

/** A Mem for one poll. Words are cached, so a reader may read a field twice for free. */
export const createMem = (read32: Read32): Mem => {
  // Inline 8-slot cache covers typical polls without allocating a Map; spills to Map past 8 unique words.
  let k0 = -1,
    v0 = 0,
    k1 = -1,
    v1 = 0,
    k2 = -1,
    v2 = 0,
    k3 = -1,
    v3 = 0,
    k4 = -1,
    v4 = 0,
    k5 = -1,
    v5 = 0,
    k6 = -1,
    v6 = 0,
    k7 = -1,
    v7 = 0;
  let count = 0;
  let overflow: Map<number, number> | null = null;
  const word = (addr: number): number => {
    // Shifting right by 2 maps every 32-bit word address (including 0x80xxxxxx KSEG0)
    // bijectively into a 30-bit non-negative V8 Smi, avoiding HeapNumber boxing in cache slots.
    const key = addr >>> 2;
    if (key === k0) return v0;
    if (key === k1) return v1;
    if (key === k2) return v2;
    if (key === k3) return v3;
    if (count > 4) {
      if (key === k4) return v4;
      if (key === k5) return v5;
      if (key === k6) return v6;
      if (key === k7) return v7;
      if (overflow !== null) {
        const hit = overflow.get(key);
        if (hit !== undefined) return hit;
      }
    }
    const aligned = (addr & ~3) >>> 0;
    const w = read32(aligned);
    if (w === null) throw new Unreadable(aligned);
    const u = w >>> 0;
    switch (count) {
      case 0:
        k0 = key;
        v0 = u;
        count = 1;
        break;
      case 1:
        k1 = key;
        v1 = u;
        count = 2;
        break;
      case 2:
        k2 = key;
        v2 = u;
        count = 3;
        break;
      case 3:
        k3 = key;
        v3 = u;
        count = 4;
        break;
      case 4:
        k4 = key;
        v4 = u;
        count = 5;
        break;
      case 5:
        k5 = key;
        v5 = u;
        count = 6;
        break;
      case 6:
        k6 = key;
        v6 = u;
        count = 7;
        break;
      case 7:
        k7 = key;
        v7 = u;
        count = 8;
        break;
      default:
        if (overflow === null) overflow = new Map<number, number>();
        overflow.set(key, u);
        break;
    }
    return u;
  };
  return new FastMem(word);
};
