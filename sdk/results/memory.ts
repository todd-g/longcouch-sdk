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
    const aligned = (addr & ~3) >>> 0;
    if (count > 0) {
      if (aligned === k0) return v0;
      if (count > 1) {
        if (aligned === k1) return v1;
        if (count > 2) {
          if (aligned === k2) return v2;
          if (count > 3) {
            if (aligned === k3) return v3;
            if (count > 4) {
              if (aligned === k4) return v4;
              if (count > 5) {
                if (aligned === k5) return v5;
                if (count > 6) {
                  if (aligned === k6) return v6;
                  if (count > 7) {
                    if (aligned === k7) return v7;
                    if (overflow !== null) {
                      const hit = overflow.get(aligned);
                      if (hit !== undefined) return hit;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    const w = read32(aligned);
    if (w === null) throw new Unreadable(aligned);
    const u = w >>> 0;
    switch (count) {
      case 0:
        k0 = aligned;
        v0 = u;
        count = 1;
        break;
      case 1:
        k1 = aligned;
        v1 = u;
        count = 2;
        break;
      case 2:
        k2 = aligned;
        v2 = u;
        count = 3;
        break;
      case 3:
        k3 = aligned;
        v3 = u;
        count = 4;
        break;
      case 4:
        k4 = aligned;
        v4 = u;
        count = 5;
        break;
      case 5:
        k5 = aligned;
        v5 = u;
        count = 6;
        break;
      case 6:
        k6 = aligned;
        v6 = u;
        count = 7;
        break;
      case 7:
        k7 = aligned;
        v7 = u;
        count = 8;
        break;
      default:
        if (overflow === null) overflow = new Map<number, number>();
        overflow.set(aligned, u);
        break;
    }
    return u;
  };
  const u8 = (addr: number) => (word(addr) >>> (24 - 8 * (addr & 3))) & 0xff;
  const u16 = (addr: number) => (word(addr) >>> (addr & 2 ? 0 : 16)) & 0xffff;
  return {
    u8,
    s8: (addr) => (u8(addr) << 24) >> 24,
    u16,
    s16: (addr) => (u16(addr) << 16) >> 16,
    u32: word,
    s32: (addr) => word(addr) | 0,
    ptr: (addr) => {
      const p = word(addr);
      return isRdramPointer(p) ? p : null;
    },
  };
};
