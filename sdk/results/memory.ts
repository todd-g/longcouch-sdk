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
  const words = new Map<number, number>();
  const word = (addr: number): number => {
    const aligned = (addr & ~3) >>> 0;
    const hit = words.get(aligned);
    if (hit !== undefined) return hit;
    const w = read32(aligned);
    if (w === null) throw new Unreadable(aligned);
    words.set(aligned, w >>> 0);
    return w >>> 0;
  };
  const u8 = (addr: number) => (word(addr) >>> (24 - 8 * (addr & 3))) & 0xff;
  const u16 = (addr: number) => (word(addr) >>> (addr & 2 ? 0 : 16)) & 0xffff;
  return {
    u8,
    s8: (addr) => (u8(addr) << 24) >> 24,
    u16,
    s16: (addr) => (u16(addr) << 16) >> 16,
    u32: (addr) => word(addr),
    s32: (addr) => word(addr) | 0,
    ptr: (addr) => {
      const p = word(addr);
      return isRdramPointer(p) ? p : null;
    },
  };
};
