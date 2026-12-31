// Pictures in the game: a plugin asks
// for a player's camera to be drawn in place of one of the game's own
// pictures, such as their character's portrait. The plugin names a surface
// and what to show on it. The room finds the texture, takes the camera
// picture and repaints it; the plugin is never handed a camera, a stream or a
// pixel.
//
// The swap is in the renderer only (../play/picture-rdp.mjs). Nothing the
// game can read changes, and each device paints its own copy.
//
// A surface is ours, not the plugin's: it says which of a game's textures
// make up the picture, named by a hash of their pixels (never the pixels
// themselves). The room learns the renderer's own key for each by watching
// what the game draws.
//
// A picture the game animates has too many textures to name. Such a surface
// goes by place instead: where on one of the game's screens each seat's
// picture is drawn, and the pieces it is drawn in.

/** The host can crop video or map a face onto a surface. The plugin never receives camera data. */
export type PictureShow = 'video' | 'face';
/** Whose picture. `each`: every seat's own, on the part of the surface that is theirs (their character's portrait). */
export type PictureWho = 'each';

/** What a plugin writes in its `pictures` list. */
export interface PictureAsk {
  readonly surface: string;
  readonly show: PictureShow;
  readonly who?: PictureWho;
}

/** What the room is handed for one plugin: checked copies, never the plugin's own objects. */
export interface PicturesRequest {
  readonly pluginId: string;
  readonly asks: ReadonlyArray<Readonly<{ surface: string; show: PictureShow; who: PictureWho }>>;
}

/** One texture of a surface. */
export interface PictureTexture {
  /**
   * FNV-1a of its pixels as RGBA8, row by row: 8 hex digits. Five bits of colour become eight as
   * `floor((c * 255 + 15) / 31)`, one bit of alpha becomes 0 or 255.
   */
  readonly pixels: string;
  /** Width and height in the game's texels. */
  readonly size: readonly [number, number];
  /**
   * For one picture across several textures (a sign drawn in two halves): this texture's left and top in the
   * whole picture, in the game's texels. Only on a surface for one seat (`leader`, `last`).
   */
  readonly at?: readonly [number, number];
}

/** The rectangles a picture is drawn in, for a surface that goes by place. */
export interface PicturePieces {
  /** `r`: 16-bit colour. `c`: 8-bit with a palette. As ../play/picture-rdp.mjs names them. */
  readonly kind: 'r' | 'c';
  /** How many across and down. */
  readonly grid: readonly [number, number];
  /** Each one's width and height on the game's picture, in the game's pixels. */
  readonly step: readonly [number, number];
  /**
   * Each one's texture, in texels. Often one more than `step` each way: the piece carries its neighbour's
   * first column and row, so the join does not show.
   */
  readonly size: readonly [number, number];
  /**
   * `last-seat-first`: the game slides the pictures in along their row, drawing the last seat's first and
   * each one's pieces left to right, top row first. Said so a picture is ours while it slides, by its order
   * in the frame. Left out, a picture is ours only once it is at its place.
   */
  readonly slides?: 'last-seat-first';
}

export interface PictureSurface {
  readonly id: string;
  /** The results reader's id for the game. */
  readonly game: string;
  /**
   * `character`: one texture per character; a seat's picture goes on the one for the character it plays.
   * `seat`: by place; a seat's picture goes where the game draws that seat's, whatever the character.
   * `leader`, `last`: one seat's picture on every texture of the surface: the seat in first place, or in last.
   */
  readonly per: 'character' | 'seat' | 'leader' | 'last';
  /**
   * Full capture size for the 2x renderer. Native draws still use the game's texture size.
   */
  readonly paint: readonly [number, number];
  /**
   * How many of the game's own texels to keep round the edge (its frame), 0 for none. The camera picture is
   * drawn inside them. By place, the edge is left clear instead, and what the game draws behind shows.
   */
  readonly keep: number;
  /**
   * By character, as the game's reader names them ("luigi", "krunch"). For one seat (`leader`, `last`), one
   * entry per picture the game draws (each sign), its textures placed by `at`. Empty for a surface by place.
   */
  readonly textures: Readonly<Record<string, readonly PictureTexture[]>>;
  /**
   * By character: where the texture is drawn flat on the screen (a rectangle: the HUD, a list), it is painted
   * only while this screen is up, as ../play/picture-cast.mjs names it. Where it is drawn in the world, always.
   * Left out, everywhere.
   */
  readonly flat?: string;
  /** By place: the screen it is on, as ../play/picture-cast.mjs names it. */
  readonly screen?: string;
  /** By place: the pieces each seat's picture is drawn in. `paint` covers the grid once or twice in each direction. */
  readonly pieces?: PicturePieces;
  /**
   * By place: the left and top of each seat's picture on the game's picture (320 wide, as the game counts),
   * in seat order, by how many people play.
   */
  readonly places?: Readonly<Record<number, ReadonlyArray<readonly [number, number]>>>;
}

const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

// Bit-sliced 128-byte parallel FNV-1a Wasm SIMD accelerator.
// Exploits the exact algebraic identity (h ^ b) * P == (h + ((h & 0xff) ^ b) - (h & 0xff)) * P (mod 2^32):
// the low-8-bit recurrence r_{k+1} = ((r_k ^ b_k) * 0x93) & 0xff has bit-plane j depending solely
// on planes 0..j-1 plus a single linear XOR with r_{k,j}, allowing 128 bytes to be solved via
// dual-i64 parallel prefix-XOR while NEON i32x4.mul accumulates the linear polynomial in P.
// Produces bit-for-bit identical 32-bit FNV-1a digests; falls back cleanly to JS if Wasm SIMD is unavailable.
interface WasmFnvKernel {
  readonly mem: Uint8Array;
  readonly hashChunk: (seed: number, len: number) => number;
  readonly dataOffset: number;
  readonly chunkSize: number;
}

function buildWasmFnvKernel(): WasmFnvKernel | null {
  if (typeof WebAssembly !== 'object' || typeof WebAssembly.Module !== 'function') return null;
  try {
    const leb = (n: number): number[] => {
      const out: number[] = [];
      do {
        let b = n & 0x7f;
        n >>>= 7;
        if (n !== 0) b |= 0x80;
        out.push(b);
      } while (n !== 0);
      return out;
    };
    const sleb = (n: number): number[] => {
      const out: number[] = [];
      let more = true;
      while (more) {
        let b = n & 0x7f;
        n >>= 7;
        if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
        else b |= 0x80;
        out.push(b);
      }
      return out;
    };
    const sec = (id: number, bytes: readonly number[]): number[] => [id, ...leb(bytes.length), ...bytes];

    const P = FNV_PRIME | 0;
    const Ppow = new Int32Array(129);
    Ppow[0] = 1;
    for (let k = 1; k <= 128; k++) Ppow[k] = Math.imul(Ppow[k - 1]!, P);
    const P128 = Ppow[128]!;

    const DATA_OFF = 1024;
    const CHUNK_SIZE = 65536; // fits comfortably in 2 pages (128 KiB) starting at DATA_OFF

    // params: 0 = $seed (i32), 1 = $len (i32)
    // i32 locals (2..4): 2=$h, 3=$i, 4=$lim
    const L_SEED = 0, L_LEN = 1, L_H = 2, L_I = 3, L_LIM = 4;
    // i64 locals (5..32 = 28 locals; reuse dead X slots to avoid spills):
    const RF = [5, 6, 7, 8, 9, 10, 11, 12];
    const XL = [13, 14, 15, 16, 17, 14, 15, 13];
    const XH = [18, 19, 20, 21, 22, 19, 20, 18];
    const L_UL = 23, L_UH = 24, L_RNL = 25, L_RNH = 26, L_CAL = 27, L_CAH = 28;
    const L_CBL = 29, L_CBH = 30, L_SAL = 31, L_SAH = 32;
    // v128 locals (33..58 = 26 locals):
    const B = [33, 34, 35, 36, 37, 38, 39, 40];
    const R = [41, 42, 43, 44, 45, 46, 47, 48];
    const L_ACC0 = 49, L_ACC1 = 50, L_T0 = 51, L_T1 = 52, L_T2 = 53, L_T3 = 54;
    const L_M1 = 55, L_M2 = 56, L_M3 = 57, L_ZERO = 58;

    const lg = (i: number) => [0x20, i];
    const ls = (i: number) => [0x21, i];
    const lt = (i: number) => [0x22, i];
    const i32const = (n: number) => [0x41, ...sleb(n)];
    const i64const = (n: number) => [0x42, ...sleb(n)];
    const i32add = [0x6a], i32mul = [0x6c], i32and = [0x71], i32xor = [0x73], i32shru = [0x76];
    const i64sub = [0x7d], i64and = [0x83], i64or = [0x84], i64xor = [0x85];
    const i64shl = [0x86], i64shrs = [0x87], i64shru = [0x88];

    const v128load = (off: number) => [0xfd, 0x00, 0x00, ...leb(off)];
    const v128const = (bytes16: readonly number[]) => [0xfd, 0x0c, ...bytes16];
    const v128xor = [0xfd, 0x51], v128and = [0xfd, 0x4e];
    const i8x16shuffle = (lanes: readonly number[]) => [0xfd, 0x0d, ...lanes];
    const i64x2splat = [0xfd, 0x12];
    const i64x2extract = (lane: number) => [0xfd, 0x1d, lane];
    const i64x2replace = (lane: number) => [0xfd, 0x1e, lane];
    const i64x2shl = [0xfd, 0xcb, 0x01];
    const i64x2shr_u = [0xfd, 0xcd, 0x01];
    const i32x4extract = (lane: number) => [0xfd, 0x1b, lane];
    const i32x4add = [0xfd, 0xae, 0x01];
    const i32x4mul = [0xfd, 0xb5, 0x01];
    const i16x8sub = [0xfd, 0x91, 0x01];
    const i16x8extLoU = [0xfd, 0x89, 0x01];
    const i16x8extHiU = [0xfd, 0x8a, 0x01];
    const i32x4extLoS = [0xfd, 0xa7, 0x01];
    const i32x4extHiS = [0xfd, 0xa8, 0x01];

    const M1_BYTES = [0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00, 0xaa, 0x00];
    const M2_BYTES = [0xcc, 0xcc, 0x00, 0x00, 0xcc, 0xcc, 0x00, 0x00, 0xcc, 0xcc, 0x00, 0x00, 0xcc, 0xcc, 0x00, 0x00];
    const M3_BYTES = [0xf0, 0xf0, 0xf0, 0xf0, 0x00, 0x00, 0x00, 0x00, 0xf0, 0xf0, 0xf0, 0xf0, 0x00, 0x00, 0x00, 0x00];
    const UNZ1_LO = [0, 8, 16, 24, 1, 9, 17, 25, 2, 10, 18, 26, 3, 11, 19, 27];
    const UNZ1_HI = [4, 12, 20, 28, 5, 13, 21, 29, 6, 14, 22, 30, 7, 15, 23, 31];
    const ZIP8_LO = [0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23];
    const ZIP8_HI = [8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31];
    const ZIP16_LO = [0, 1, 16, 17, 2, 3, 18, 19, 4, 5, 20, 21, 6, 7, 22, 23];
    const ZIP16_HI = [8, 9, 24, 25, 10, 11, 26, 27, 12, 13, 28, 29, 14, 15, 30, 31];
    const ZIP32_LO = [0, 1, 2, 3, 16, 17, 18, 19, 4, 5, 6, 7, 20, 21, 22, 23];
    const ZIP32_HI = [8, 9, 10, 11, 24, 25, 26, 27, 12, 13, 14, 15, 28, 29, 30, 31];
    const ZIP64_LO = [0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23];
    const ZIP64_HI = [8, 9, 10, 11, 12, 13, 14, 15, 24, 25, 26, 27, 28, 29, 30, 31];

    const bitTranspose8x8 = (src: number, dst: number): number[] => [
      ...lg(src), ...ls(L_T0),
      ...lg(L_T0), ...lg(L_T0), ...i32const(7), ...i64x2shr_u, ...v128xor, ...lg(L_M1), ...v128and, ...lt(L_T1),
      ...lg(L_T0), ...v128xor, ...lg(L_T1), ...i32const(7), ...i64x2shl, ...v128xor, ...ls(L_T0),
      ...lg(L_T0), ...lg(L_T0), ...i32const(14), ...i64x2shr_u, ...v128xor, ...lg(L_M2), ...v128and, ...lt(L_T1),
      ...lg(L_T0), ...v128xor, ...lg(L_T1), ...i32const(14), ...i64x2shl, ...v128xor, ...ls(L_T0),
      ...lg(L_T0), ...lg(L_T0), ...i32const(28), ...i64x2shr_u, ...v128xor, ...lg(L_M3), ...v128and, ...lt(L_T1),
      ...lg(L_T0), ...v128xor, ...lg(L_T1), ...i32const(28), ...i64x2shl, ...v128xor, ...ls(dst),
    ];

    const forwardTransposeToB = (): number[] => {
      const out: number[] = [];
      for (let k = 0; k < 8; k++) {
        out.push(...lg(L_I), ...v128load(k * 16), ...ls(R[k]!));
        out.push(...bitTranspose8x8(R[k]!, R[k]!));
      }
      for (let p = 0; p < 4; p++) {
        out.push(...lg(R[p * 2]!), ...lg(R[p * 2 + 1]!), ...i8x16shuffle(UNZ1_LO), ...ls(B[p * 2]!));
        out.push(...lg(R[p * 2]!), ...lg(R[p * 2 + 1]!), ...i8x16shuffle(UNZ1_HI), ...ls(B[p * 2 + 1]!));
      }
      for (const [a, b, d0, d1] of [[0, 2, 0, 1], [4, 6, 2, 3], [1, 3, 4, 5], [5, 7, 6, 7]] as const) {
        out.push(...lg(B[a]!), ...lg(B[b]!), ...i8x16shuffle(ZIP32_LO), ...ls(R[d0]!));
        out.push(...lg(B[a]!), ...lg(B[b]!), ...i8x16shuffle(ZIP32_HI), ...ls(R[d1]!));
      }
      for (const [a, b, d0, d1] of [[0, 2, 0, 1], [1, 3, 2, 3], [4, 6, 4, 5], [5, 7, 6, 7]] as const) {
        out.push(...lg(R[a]!), ...lg(R[b]!), ...i8x16shuffle(ZIP64_LO), ...ls(B[d0]!));
        out.push(...lg(R[a]!), ...lg(R[b]!), ...i8x16shuffle(ZIP64_HI), ...ls(B[d1]!));
      }
      return out;
    };

    const getBL = (j: number) => [...lg(B[j]!), ...i64x2extract(0)];
    const getBH = (j: number) => [...lg(B[j]!), ...i64x2extract(1)];

    const solvePlaneDual64 = (j: number): number[] => {
      const out: number[] = [];
      for (const s of [1, 2, 4, 8, 16, 32]) {
        out.push(...lg(L_UL), ...lg(L_UL), ...i64const(s), ...i64shl, ...i64xor, ...ls(L_UL));
        out.push(...lg(L_UH), ...lg(L_UH), ...i64const(s), ...i64shl, ...i64xor, ...ls(L_UH));
      }
      out.push(...lg(L_UL), ...i64const(0), ...lg(RF[j]!), ...i64sub, ...i64xor, ...lt(L_RNL));
      out.push(...i64const(63), ...i64shrs, ...lg(L_UH), ...i64xor, ...ls(L_RNH));
      out.push(...lg(L_RNL), ...i64const(1), ...i64shl, ...lg(RF[j]!), ...i64or, ...lt(L_UL));
      out.push(...getBL(j), ...i64xor, ...ls(XL[j]!));
      out.push(...lg(L_RNH), ...i64const(1), ...i64shl, ...lg(L_RNL), ...i64const(63), ...i64shru, ...i64or, ...lt(L_UH));
      out.push(...getBH(j), ...i64xor, ...ls(XH[j]!));
      out.push(...lg(L_UL), ...i64x2splat, ...lg(L_UH), ...i64x2replace(1), ...ls(R[j]!));
      out.push(...lg(L_RNH), ...i64const(63), ...i64shru, ...ls(RF[j]!));
      return out;
    };

    const interleaveRtoB = (): number[] => {
      const out: number[] = [];
      for (let p = 0; p < 4; p++) {
        out.push(...lg(R[p * 2]!), ...lg(R[p * 2 + 1]!), ...i8x16shuffle(ZIP8_LO), ...ls(B[p * 2]!));
        out.push(...lg(R[p * 2]!), ...lg(R[p * 2 + 1]!), ...i8x16shuffle(ZIP8_HI), ...ls(B[p * 2 + 1]!));
      }
      for (const [a, b, d0, d1] of [[0, 2, 0, 1], [1, 3, 2, 3], [4, 6, 4, 5], [5, 7, 6, 7]] as const) {
        out.push(...lg(B[a]!), ...lg(B[b]!), ...i8x16shuffle(ZIP16_LO), ...ls(R[d0]!));
        out.push(...lg(B[a]!), ...lg(B[b]!), ...i8x16shuffle(ZIP16_HI), ...ls(R[d1]!));
      }
      for (let q = 0; q < 4; q++) {
        out.push(...lg(R[q]!), ...lg(R[q + 4]!), ...i8x16shuffle(ZIP32_LO), ...ls(B[q * 2]!));
        out.push(...lg(R[q]!), ...lg(R[q + 4]!), ...i8x16shuffle(ZIP32_HI), ...ls(B[q * 2 + 1]!));
      }
      return out;
    };

    const transposeAndAccum16 = (vecIdx: number): number[] => {
      const acc = (vecIdx & 1) === 0 ? L_ACC0 : L_ACC1;
      const out: number[] = [];
      out.push(...bitTranspose8x8(B[vecIdx]!, L_T0));
      out.push(...lg(L_T0), ...lg(L_I), ...v128load(vecIdx * 16), ...v128xor, ...ls(L_T1));
      out.push(...lg(L_T1), ...i16x8extLoU, ...lg(L_T0), ...i16x8extLoU, ...i16x8sub, ...ls(L_T2));
      out.push(
        ...lg(acc),
        ...lg(L_T2), ...i32x4extLoS, ...i32const(0), ...v128load(vecIdx * 64 + 0), ...i32x4mul, ...i32x4add,
        ...lg(L_T2), ...i32x4extHiS, ...i32const(0), ...v128load(vecIdx * 64 + 16), ...i32x4mul, ...i32x4add,
      );
      out.push(...lg(L_T1), ...i16x8extHiU, ...lg(L_T0), ...i16x8extHiU, ...i16x8sub, ...ls(L_T2));
      out.push(
        ...lg(L_T2), ...i32x4extLoS, ...i32const(0), ...v128load(vecIdx * 64 + 32), ...i32x4mul, ...i32x4add,
        ...lg(L_T2), ...i32x4extHiS, ...i32const(0), ...v128load(vecIdx * 64 + 48), ...i32x4mul, ...i32x4add,
        ...ls(acc),
      );
      return out;
    };

    const dualXor2B = (j: number, bL: number, bH: number, dL: number, dH: number) => [
      ...getBL(j), ...lg(bL), ...i64xor, ...ls(dL),
      ...getBH(j), ...lg(bH), ...i64xor, ...ls(dH),
    ];
    const dualXor3B = (j: number, bL: number, bH: number, cL: number, cH: number, dL: number, dH: number) => [
      ...getBL(j), ...lg(bL), ...i64xor, ...lg(cL), ...i64xor, ...ls(dL),
      ...getBH(j), ...lg(bH), ...i64xor, ...lg(cH), ...i64xor, ...ls(dH),
    ];
    const dualXor3 = (aL: number, aH: number, bL: number, bH: number, cL: number, cH: number, dL: number, dH: number) => [
      ...lg(aL), ...lg(bL), ...i64xor, ...lg(cL), ...i64xor, ...ls(dL),
      ...lg(aH), ...lg(bH), ...i64xor, ...lg(cH), ...i64xor, ...ls(dH),
    ];
    const dualAnd2 = (aL: number, aH: number, bL: number, bH: number, dL: number, dH: number) => [
      ...lg(aL), ...lg(bL), ...i64and, ...ls(dL),
      ...lg(aH), ...lg(bH), ...i64and, ...ls(dH),
    ];
    const dualMaj3 = (aL: number, aH: number, bL: number, bH: number, cL: number, cH: number, dL: number, dH: number) => [
      ...lg(aL), ...lg(bL), ...i64and, ...lg(cL), ...lg(aL), ...lg(bL), ...i64xor, ...i64and, ...i64or, ...ls(dL),
      ...lg(aH), ...lg(bH), ...i64and, ...lg(cH), ...lg(aH), ...lg(bH), ...i64xor, ...i64and, ...i64or, ...ls(dH),
    ];

    const initRF: number[] = [];
    for (let j = 0; j < 8; j++) {
      initRF.push(...lg(L_SEED));
      if (j > 0) initRF.push(...i32const(j), ...i32shru);
      initRF.push(...i32const(1), ...i32and, 0xad, ...ls(RF[j]!));
    }

    const body: number[] = [
      3, 3, 0x7f, 28, 0x7e, 26, 0x7b,
      ...lg(L_SEED), ...ls(L_H),
      ...initRF,
      ...v128const([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), ...ls(L_ZERO),
      ...v128const(M1_BYTES), ...ls(L_M1),
      ...v128const(M2_BYTES), ...ls(L_M2),
      ...v128const(M3_BYTES), ...ls(L_M3),
      ...i32const(DATA_OFF), ...ls(L_I),
      ...i32const(DATA_OFF), ...lg(L_LEN), ...i32const(-128), ...i32and, ...i32add, ...ls(L_LIM),

      0x02, 0x40, 0x03, 0x40,
      ...lg(L_I), ...lg(L_LIM), 0x4f, 0x0d, 1,
      ...forwardTransposeToB(),

      ...getBL(0), ...ls(L_UL), ...getBH(0), ...ls(L_UH), ...solvePlaneDual64(0),
      ...dualXor2B(1, XL[0]!, XH[0]!, L_UL, L_UH), ...solvePlaneDual64(1),
      ...dualAnd2(XL[1]!, XH[1]!, XL[0]!, XH[0]!, L_CAL, L_CAH),
      ...dualXor3B(2, XL[1]!, XH[1]!, L_CAL, L_CAH, L_UL, L_UH), ...solvePlaneDual64(2),
      ...dualMaj3(XL[2]!, XH[2]!, XL[1]!, XH[1]!, L_CAL, L_CAH, L_CAL, L_CAH),
      ...dualXor3B(3, XL[2]!, XH[2]!, L_CAL, L_CAH, L_UL, L_UH), ...solvePlaneDual64(3),
      ...dualMaj3(XL[3]!, XH[3]!, XL[2]!, XH[2]!, L_CAL, L_CAH, L_CAL, L_CAH),
      ...dualXor3(XL[3]!, XH[3]!, XL[0]!, XH[0]!, L_CAL, L_CAH, L_SAL, L_SAH),
      ...dualMaj3(XL[3]!, XH[3]!, XL[0]!, XH[0]!, L_CAL, L_CAH, L_CAL, L_CAH),
      ...dualXor2B(4, L_SAL, L_SAH, L_UL, L_UH), ...solvePlaneDual64(4),
      ...dualAnd2(XL[4]!, XH[4]!, L_SAL, L_SAH, L_CBL, L_CBH),
      ...dualXor3(XL[4]!, XH[4]!, XL[1]!, XH[1]!, L_CAL, L_CAH, L_SAL, L_SAH),
      ...dualMaj3(XL[4]!, XH[4]!, XL[1]!, XH[1]!, L_CAL, L_CAH, L_CAL, L_CAH),
      ...dualXor3B(5, L_SAL, L_SAH, L_CBL, L_CBH, L_UL, L_UH), ...solvePlaneDual64(5),
      ...dualMaj3(XL[5]!, XH[5]!, L_SAL, L_SAH, L_CBL, L_CBH, L_CBL, L_CBH),
      ...dualXor3(XL[5]!, XH[5]!, XL[2]!, XH[2]!, L_CAL, L_CAH, L_SAL, L_SAH),
      ...dualMaj3(XL[5]!, XH[5]!, XL[2]!, XH[2]!, L_CAL, L_CAH, L_CAL, L_CAH),
      ...dualXor3B(6, L_SAL, L_SAH, L_CBL, L_CBH, L_UL, L_UH), ...solvePlaneDual64(6),
      ...dualMaj3(XL[6]!, XH[6]!, L_SAL, L_SAH, L_CBL, L_CBH, L_CBL, L_CBH),
      ...getBL(7), ...lg(XL[6]!), ...i64xor, ...lg(XL[3]!), ...i64xor, ...lg(XL[0]!), ...i64xor,
      ...lg(L_CAL), ...i64xor, ...lg(L_CBL), ...i64xor, ...ls(L_UL),
      ...getBH(7), ...lg(XH[6]!), ...i64xor, ...lg(XH[3]!), ...i64xor, ...lg(XH[0]!), ...i64xor,
      ...lg(L_CAH), ...i64xor, ...lg(L_CBH), ...i64xor, ...ls(L_UH),
      ...solvePlaneDual64(7),

      ...interleaveRtoB(),
      ...lg(L_ZERO), ...ls(L_ACC0), ...lg(L_ZERO), ...ls(L_ACC1),
      ...transposeAndAccum16(0), ...transposeAndAccum16(1),
      ...transposeAndAccum16(2), ...transposeAndAccum16(3),
      ...transposeAndAccum16(4), ...transposeAndAccum16(5),
      ...transposeAndAccum16(6), ...transposeAndAccum16(7),
      ...lg(L_ACC0), ...lg(L_ACC1), ...i32x4add, ...ls(L_ACC0),

      ...lg(L_H), ...i32const(P128), ...i32mul,
      ...lg(L_ACC0), ...i32x4extract(0), ...i32add,
      ...lg(L_ACC0), ...i32x4extract(1), ...i32add,
      ...lg(L_ACC0), ...i32x4extract(2), ...i32add,
      ...lg(L_ACC0), ...i32x4extract(3), ...i32add,
      ...ls(L_H),

      ...lg(L_I), ...i32const(128), ...i32add, ...ls(L_I),
      0x0c, 0,
      0x0b, 0x0b,

      ...i32const(DATA_OFF), ...lg(L_LEN), ...i32add, ...ls(L_LIM),
      0x02, 0x40, 0x03, 0x40,
      ...lg(L_I), ...lg(L_LIM), 0x4f, 0x0d, 1,
      ...lg(L_I), 0x2d, 0, 0,
      ...lg(L_H), ...i32xor, ...i32const(P), ...i32mul, ...ls(L_H),
      ...lg(L_I), ...i32const(1), ...i32add, ...ls(L_I),
      0x0c, 0,
      0x0b, 0x0b,

      ...lg(L_H), 0x0b,
    ];

    const bytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...sec(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]), // (i32, i32) -> i32
      ...sec(3, [1, 0]),
      ...sec(5, [1, 0, 2]), // 2 pages = 128 KiB
      ...sec(7, [2, 1, 0x6d, 2, 0, 1, 0x68, 0, 0]),
      ...sec(10, [1, ...leb(body.length), ...body]),
    ]);
    const inst = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    const memory = inst.exports.m as WebAssembly.Memory;
    const memI32 = new Int32Array(memory.buffer);
    for (let k = 0; k < 128; k++) memI32[k] = Ppow[128 - k]!;
    return {
      mem: new Uint8Array(memory.buffer),
      hashChunk: inst.exports.h as (seed: number, len: number) => number,
      dataOffset: DATA_OFF,
      chunkSize: CHUNK_SIZE,
    };
  } catch {
    return null;
  }
}

let wasmFnvKernel: WasmFnvKernel | null | undefined;
const WASM_MIN_LEN = 256;

function getWasmFnvKernel(): WasmFnvKernel | null {
  if (wasmFnvKernel === undefined) wasmFnvKernel = buildWasmFnvKernel();
  return wasmFnvKernel;
}

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const taBufferGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'buffer')?.get as
  | ((this: ArrayBufferView) => ArrayBufferLike)
  | undefined;
const taByteOffsetGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteOffset')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;
const taByteLengthGet = Object.getOwnPropertyDescriptor(typedArrayProto, 'byteLength')?.get as
  | ((this: ArrayBufferView) => number)
  | undefined;

function hashByteViewWasm(data: Uint8Array | Uint8ClampedArray, kernel: WasmFnvKernel): string | null {
  if (!ArrayBuffer.isView(data) || !taBufferGet || !taByteOffsetGet || !taByteLengthGet) return null;
  const proto = Object.getPrototypeOf(data);
  if (proto !== Uint8Array.prototype && proto !== Uint8ClampedArray.prototype) return null;
  const byteLength = taByteLengthGet.call(data);
  const len = data.length;
  if (len !== byteLength) return null;
  const buf = taBufferGet.call(data);
  const byteOffset = taByteOffsetGet.call(data);
  const { mem, hashChunk, dataOffset, chunkSize } = kernel;
  if (len <= chunkSize) {
    mem.set(new Uint8Array(buf, byteOffset, len), dataOffset);
    return (hashChunk(FNV_OFFSET_BASIS | 0, len) >>> 0).toString(16).padStart(8, '0');
  }
  let h = FNV_OFFSET_BASIS | 0;
  for (let off = 0; off < len; off += chunkSize) {
    const chunkLen = off + chunkSize < len ? chunkSize : len - off;
    mem.set(new Uint8Array(buf, byteOffset + off, chunkLen), dataOffset);
    h = hashChunk(h, chunkLen);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Kept as separate monomorphic loops per TypedArray element kind so V8 TurboFan
// avoids polymorphic element-kind checks when callers mix Uint8Array, Uint8ClampedArray,
// and plain ArrayLike<number> buffers.
function hashUint8Array(data: Uint8Array): string {
  if (data.length >= WASM_MIN_LEN) {
    const kernel = getWasmFnvKernel();
    if (kernel !== null) {
      const hashed = hashByteViewWasm(data, kernel);
      if (hashed !== null) return hashed;
    }
  }
  let h = FNV_OFFSET_BASIS | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 7;
  for (; i < limit; i += 8) {
    h = Math.imul(h ^ data[i]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 1]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 2]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 3]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 4]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 5]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 6]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 7]!, FNV_PRIME);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, FNV_PRIME);
  return (h >>> 0).toString(16).padStart(8, '0');
}

function hashUint8ClampedArray(data: Uint8ClampedArray): string {
  if (data.length >= WASM_MIN_LEN) {
    const kernel = getWasmFnvKernel();
    if (kernel !== null) {
      const hashed = hashByteViewWasm(data, kernel);
      if (hashed !== null) return hashed;
    }
  }
  let h = FNV_OFFSET_BASIS | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 7;
  for (; i < limit; i += 8) {
    h = Math.imul(h ^ data[i]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 1]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 2]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 3]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 4]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 5]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 6]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 7]!, FNV_PRIME);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, FNV_PRIME);
  return (h >>> 0).toString(16).padStart(8, '0');
}

function hashArrayLike(data: ArrayLike<number>): string {
  let h = FNV_OFFSET_BASIS | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 3;
  for (; i < limit; i += 4) {
    h = Math.imul(h ^ data[i]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 1]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 2]!, FNV_PRIME);
    h = Math.imul(h ^ data[i + 3]!, FNV_PRIME);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, FNV_PRIME);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** A texture's name: FNV-1a over its RGBA8 bytes. The same on every device, for the same game. */
export function pixelHash(data: ArrayLike<number>): string {
  if (ArrayBuffer.isView(data)) {
    if (data instanceof Uint8Array) return hashUint8Array(data);
    if (data instanceof Uint8ClampedArray) return hashUint8ClampedArray(data);
  }
  return hashArrayLike(data);
}

const MAX_ASKS = 4;

// Bounded direct-mapped intern cache of immutable frozen PictureAsk entries.
// Pre-populated via Array.from (CreateDataProperty) so Array.prototype[idx] accessors cannot intercept.
type FrozenPictureAsk = Readonly<{ surface: string; show: PictureShow; who: PictureWho }>;
const ASK_CACHE_SIZE = 128;
const ASK_CACHE_MASK = ASK_CACHE_SIZE - 1;
const askCache: (FrozenPictureAsk | undefined)[] = Array.from({ length: ASK_CACHE_SIZE });
const singleAskCache: (readonly [FrozenPictureAsk] | undefined)[] = Array.from({ length: ASK_CACHE_SIZE });
const hasOwn = Object.prototype.hasOwnProperty;

function askCacheIndex(surface: string, show: PictureShow): number {
  const len = surface.length;
  return (
    (Math.imul(surface.charCodeAt(0), 31) ^
      Math.imul(surface.charCodeAt(len - 1), 17) ^
      Math.imul(surface.charCodeAt(len >> 1), 13) ^
      (len << 1) ^
      (show === 'face' ? 1 : 0)) &
    ASK_CACHE_MASK
  );
}

// Validates surface ID and returns the cached immutable PictureAsk entry (or null if invalid).
// Because only valid surface IDs are ever inserted into askCache, cache hits bypass the
// per-character surface ID scan cleanly.
function validateAndInternAsk(surface: string, show: PictureShow): FrozenPictureAsk | null {
  const len = surface.length;
  if (len < 2 || len > 48) return null;
  const idx = askCacheIndex(surface, show);
  const cached = askCache[idx];
  if (cached !== undefined && cached.surface === surface && cached.show === show) {
    return cached;
  }
  if (!isValidSurfaceId(surface)) return null;
  const entry: FrozenPictureAsk = Object.freeze({ surface, show, who: 'each' as const });
  askCache[idx] = entry;
  singleAskCache[idx] = Object.freeze([entry] as const);
  return entry;
}

// ASCII character class bitmask table:
// bit 0 (1): 0-9, bit 1 (2): a-f, bit 2 (4): g-z, bit 3 (8): '-', bit 4 (16): '.'
const CHAR_FLAGS = new Uint8Array(128);
for (let c = 48; c <= 57; c++) CHAR_FLAGS[c] = 1;
for (let c = 97; c <= 102; c++) CHAR_FLAGS[c] = 2;
for (let c = 103; c <= 122; c++) CHAR_FLAGS[c] = 4;
CHAR_FLAGS[45] = 8;
CHAR_FLAGS[46] = 16;

// Exact ASCII equivalents of /^[a-z0-9][a-z0-9.-]{1,47}$/, /^[a-z][a-z0-9-]{0,23}$/, and /^[0-9a-f]{8}$/.
function isValidSurfaceId(s: string): boolean {
  const len = s.length;
  if (len < 2 || len > 48) return false;
  const c0 = s.charCodeAt(0);
  if (c0 >= 128 || (CHAR_FLAGS[c0]! & 7) === 0) return false;
  for (let i = 1; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || (CHAR_FLAGS[c]! & 31) === 0) return false;
  }
  return true;
}

function isValidScreenOrWho(s: string): boolean {
  const len = s.length;
  if (len < 1 || len > 24) return false;
  const c0 = s.charCodeAt(0);
  if (c0 >= 128 || (CHAR_FLAGS[c0]! & 6) === 0) return false;
  for (let i = 1; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || (CHAR_FLAGS[c]! & 15) === 0) return false;
  }
  return true;
}

function isValidPixelsHex(s: string): boolean {
  if (typeof s !== 'string' || s.length !== 8) return false;
  for (let i = 0; i < 8; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || (CHAR_FLAGS[c]! & 3) === 0) return false;
  }
  return true;
}

function isWhole(n: number, low: number, high: number): boolean {
  return typeof n === 'number' && (n | 0) === n && n >= low && n <= high;
}

function fitsPiece(size: number, step: number): boolean {
  return isWhole(step, 8, 64) && (size === step || size === step + 1) && size <= 64;
}

function hasAnyOwnKey(obj: object): boolean {
  for (const k in obj) {
    if (Object.hasOwn(obj, k)) return true;
  }
  return false;
}

const pair = ([a, b]: readonly [number, number]): readonly [number, number] => Object.freeze([a, b] as const);

const freezeSurface = (surface: PictureSurface): PictureSurface =>
  Object.freeze({
    ...surface,
    paint: pair(surface.paint),
    ...(surface.pieces && {
      pieces: Object.freeze({
        kind: surface.pieces.kind,
        grid: pair(surface.pieces.grid),
        step: pair(surface.pieces.step),
        size: pair(surface.pieces.size),
        ...(surface.pieces.slides && { slides: surface.pieces.slides }),
      }),
    }),
    ...(surface.places && {
      places: Object.freeze(
        Object.fromEntries(
          Object.entries(surface.places).map(([count, list]) => [count, Object.freeze(list.map(pair))]),
        ),
      ),
    }),
    textures: Object.freeze(
      Object.fromEntries(
        Object.entries(surface.textures).map(([who, list]) => [
          who,
          Object.freeze(
            list.map((t) =>
              Object.freeze({
                pixels: t.pixels,
                size: pair(t.size),
                ...(t.at && { at: pair(t.at) }),
              }),
            ),
          ),
        ]),
      ),
    ),
  });

// The portraits were found by running each game with a texture census
// (picture-census.mjs) and looking at what it drew; llp/0006 says how.
// Nothing of the games is kept here but these hashes and sizes.
const one = (pixels: string, size: number): readonly PictureTexture[] => [{ pixels, size: [size, size] }];
/** A 64x64 picture the game draws as two 32x64 textures side by side. */
const halves = (left: string, right: string): readonly PictureTexture[] => [
  { pixels: left, size: [32, 64], at: [0, 0] },
  { pixels: right, size: [32, 64], at: [32, 0] },
];

const LISTED: readonly PictureSurface[] = [
  // Mario Kart 64: the 32x32 portraits, each in a frame of its character's
  // colour three texels wide. In a race with two to four players they slide
  // along the bar across the middle of the screen, in rank order. Live
  // Portraits no longer asks for it: too small to be worth it.
  {
    id: 'mk64.portraits',
    game: 'mk64',
    per: 'character',
    paint: [64, 64],
    keep: 3,
    textures: {
      mario: one('6e43391b', 32),
      luigi: one('1c85559e', 32),
      yoshi: one('a33b365f', 32),
      toad: one('8e840ef2', 32),
      dk: one('97af4742', 32),
      wario: one('92ea5159', 32),
      peach: one('19226485', 32),
      bowser: one('1cba6cde', 32),
    },
  },
  // Diddy Kong Racing: the 40x40 portraits, each in a white frame two texels
  // wide. On the boards in the battle maps (by each player's chest in Smokey
  // Castle), on the finish order list after a race, and down the right of the
  // screen in a battle. A normal race's HUD has none. Flat on the screen they
  // are painted on the finish order list only: down the right in a battle
  // they were not worth it.
  {
    id: 'dkr.portraits',
    game: 'dkr',
    per: 'character',
    paint: [80, 80],
    keep: 2,
    flat: 'results',
    textures: {
      krunch: one('c948d306', 40),
      bumper: one('0e1699be', 40),
      tiptup: one('36429f4d', 40),
      conker: one('d22d3eb0', 40),
      timber: one('9a54fbb3', 40),
      banjo: one('64e8e726', 40),
      drumstick: one('10114753', 40),
      pipsy: one('4fd09077', 40),
      tt: one('a3ab04b9', 40),
      diddy: one('33d84656', 40),
    },
  },
  // Mario Kart 64: the big pictures on the ranking screen after a Versus race
  // or a Battle, one per player in controller order, with WINNER and LOSER
  // beside them. Each is 64x64, drawn as four rectangles, and the game
  // animates it, so it goes by place. The game's picture has clear edges and
  // sits on a box in the player's colour: the edge is left clear so the box's
  // frame still shows.
  {
    id: 'mk64.results',
    game: 'mk64',
    per: 'seat',
    paint: [128, 128],
    keep: 2,
    textures: {},
    screen: 'results',
    pieces: { kind: 'r', grid: [2, 2], step: [32, 32], size: [33, 33], slides: 'last-seat-first' },
    places: {
      2: [
        [80, 35],
        [176, 35],
      ],
      3: [
        [50, 35],
        [128, 35],
        [206, 35],
      ],
      4: [
        [24, 35],
        [93, 35],
        [162, 35],
        [231, 35],
      ],
    },
  },
  // Mario Kart 64: the big pictures by the track that the race leader's camera
  // goes on, each drawn by the game as 3D triangles from one or two 32x64
  // textures. Found with picture-census.mjs on every course in a 2-player race
  // (2026-12-21); the ones left out were too small or too far off to see in a
  // split screen (the neon Toads on Toad's Turnpike, Peach's window) or a wide
  // strip a face doesn't fit (the 128x32 billboards).
  {
    id: 'mk64.signs',
    game: 'mk64',
    per: 'leader',
    paint: [128, 128],
    keep: 0,
    textures: {
      // Luigi Raceway: the big Luigi face on the tower that spins after the tunnel.
      'luigi-cube': halves('b7609fde', '9315bccb'),
      // Mario Raceway: Mario giving a peace sign by "GO", over the first straight.
      'mario-go': halves('9133cbb9', '65bc6203'),
      // Wario Stadium: Wario's face, round the whole wall of the stadium.
      'wario-wall': [{ pixels: '05fccfeb', size: [32, 64], at: [0, 0] }],
      // Bowser's Castle: the framed pictures of Bowser along both walls of the hall.
      'bowser-portrait': halves('750ad497', 'a50a5ad3'),
    },
  },
];
const SURFACES: readonly PictureSurface[] = LISTED.map(freezeSurface);
const VALID_FROZEN_SURFACES = new WeakSet<PictureSurface>();
const S_MK64_PORTRAITS = SURFACES[0]!;
const S_DKR_PORTRAITS = SURFACES[1]!;
const S_MK64_RESULTS = SURFACES[2]!;
const S_MK64_SIGNS = SURFACES[3]!;

/** A surface by id, for the game being played: null when there is none or it belongs to another game. */
export function pictureSurface(id: string, game: string): PictureSurface | null {
  switch (id) {
    case 'mk64.portraits':
      return game === 'mk64' ? S_MK64_PORTRAITS : null;
    case 'dkr.portraits':
      return game === 'dkr' ? S_DKR_PORTRAITS : null;
    case 'mk64.results':
      return game === 'mk64' ? S_MK64_RESULTS : null;
    case 'mk64.signs':
      return game === 'mk64' ? S_MK64_SIGNS : null;
    default:
      return null;
  }
}

export const pictureSurfaces = (): readonly PictureSurface[] => SURFACES;

/** The original camera capture, also used for TMEM on a change of quality. */
export function baseCapture(surface: PictureSurface): readonly [number, number] {
  const p = surface.pieces;
  return p ? [p.grid[0] * p.step[0], p.grid[1] * p.step[1]] : surface.paint;
}

/** True when every texture of every surface is named properly. For the tests. */
export function validPictureSurface(surface: PictureSurface): boolean {
  if (!surface || typeof surface !== 'object') return false;
  if (VALID_FROZEN_SURFACES.has(surface)) return true;
  const per = surface.per;
  if (
    typeof surface.id !== 'string' ||
    !isValidSurfaceId(surface.id) ||
    (per !== 'character' && per !== 'seat' && per !== 'leader' && per !== 'last')
  ) {
    return false;
  }
  if (
    !Array.isArray(surface.paint) ||
    !isWhole(surface.paint[0], 1, 1024) ||
    !isWhole(surface.paint[1], 1, 1024) ||
    !isWhole(surface.keep, 0, 16)
  ) {
    return false;
  }
  const textures = surface.textures;
  if (!textures || typeof textures !== 'object' || Array.isArray(textures)) return false;
  if (per === 'seat') {
    const { pieces, places, screen } = surface;
    if (
      !pieces ||
      typeof pieces !== 'object' ||
      !places ||
      typeof places !== 'object' ||
      Array.isArray(places) ||
      typeof screen !== 'string' ||
      !isValidScreenOrWho(screen) ||
      surface.flat !== undefined
    ) {
      return false;
    }
    if (hasAnyOwnKey(textures) || (pieces.kind !== 'r' && pieces.kind !== 'c')) return false;
    if (pieces.slides !== undefined && pieces.slides !== 'last-seat-first') return false;
    if (!Array.isArray(pieces.grid) || !Array.isArray(pieces.step) || !Array.isArray(pieces.size)) return false;
    // Every seat's pieces at once must fit what the renderer side holds (MAX_PLACES in ../play/picture-rdp.mjs).
    const across = pieces.grid[0];
    const down = pieces.grid[1];
    if (!isWhole(across, 1, 4) || !isWhole(down, 1, 4)) return false;
    if (across * down * 4 > 32) return false;
    // A piece's texture is its own part of the picture, or that and one more column and row.
    if (!fitsPiece(pieces.size[0], pieces.step[0]) || !fitsPiece(pieces.size[1], pieces.step[1])) return false;
    const w = across * pieces.step[0];
    const h = down * pieces.step[1];
    const scale = surface.paint[0] / w;
    if ((scale !== 1 && scale !== 2) || surface.paint[1] !== h * scale) return false;
    const maxX = 320 - w;
    const maxY = 240 - h;
    let countEntries = 0;
    for (const countKey in places) {
      if (!Object.hasOwn(places, countKey)) continue;
      countEntries++;
      const n = Number(countKey);
      const list = places[countKey as unknown as number];
      if (!isWhole(n, 1, 4) || !Array.isArray(list) || list.length !== n) return false;
      for (let i = 0; i < n; i++) {
        if (!Object.hasOwn(list, i)) return false;
        const pt = list[i];
        if (!Array.isArray(pt) || !isWhole(pt[0], 0, maxX) || !isWhole(pt[1], 0, maxY)) return false;
      }
    }
    return countEntries > 0;
  }
  if (surface.screen || surface.pieces || surface.places) return false;
  if (surface.flat !== undefined && (typeof surface.flat !== 'string' || !isValidScreenOrWho(surface.flat))) {
    return false;
  }
  const one = per === 'leader' || per === 'last';
  // For one seat the picture is cut across the textures: no frame of the game's is kept.
  if (one && surface.keep !== 0) return false;
  // A sign's textures are the renderer's to paint: no side over 64 texels.
  const side = one ? 64 : 1024;
  const maxList = one ? 8 : 1024;
  let signCount = 0;
  for (const who in textures) {
    if (!Object.hasOwn(textures, who)) continue;
    signCount++;
    if (!isValidScreenOrWho(who)) return false;
    const list = textures[who];
    if (!Array.isArray(list)) return false;
    const len = list.length;
    if (len === 0 || len > maxList) return false;
    for (let i = 0; i < len; i++) {
      if (!Object.hasOwn(list, i)) return false;
      const t = list[i];
      if (
        !t ||
        typeof t !== 'object' ||
        !isValidPixelsHex(t.pixels) ||
        !Array.isArray(t.size) ||
        !isWhole(t.size[0], 1, side) ||
        !isWhole(t.size[1], 1, side)
      ) {
        return false;
      }
      if (one) {
        if (!Array.isArray(t.at) || !isWhole(t.at[0], 0, 1024) || !isWhole(t.at[1], 0, 1024)) return false;
        // A sign is cut in parts, one per texture: the same texture twice in one sign could not be two parts.
        for (let j = 0; j < i; j++) {
          if (list[j]!.pixels === t.pixels) return false;
        }
      } else if (t.at !== undefined) {
        return false;
      }
    }
  }
  if (one && signCount === 0) return false;
  return true;
}

for (const s of SURFACES) {
  if (validPictureSurface(s)) VALID_FROZEN_SURFACES.add(s);
}

/** For a surface for one seat: the whole picture a texture is part of, as wide and high as its textures reach. */
export function pictureExtent(list: readonly PictureTexture[]): readonly [number, number] {
  let width = 0;
  let height = 0;
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    const at = t.at;
    const size = t.size;
    const right = (at ? (at[0] ?? 0) : 0) + size[0];
    const bottom = (at ? (at[1] ?? 0) : 0) + size[1];
    if (width === width && (right > width || right !== right)) width = right;
    if (height === height && (bottom > height || bottom !== bottom)) height = bottom;
  }
  return [width, height];
}

/**
 * A plugin's `pictures` as the room may use it, or null when any of it is
 * wrong: the whole list is refused, like a card that asks for a seat of 99.
 * Each field is read once, so the room gets the values that were checked.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a plugin's own value: this is its parser.
export function cleanPictureAsks(value: unknown): PicturesRequest['asks'] | null {
  if (!Array.isArray(value)) return null;
  // The length is read once: a list that grows while it is read is still held to what it said first.
  const count: unknown = value.length;
  if (typeof count !== 'number' || (count | 0) !== count || count < 1 || count > MAX_ASKS) return null;

  // Fast path for the common 1-ask case: reuses the pre-frozen 1-element tuple on cache hit.
  if (count === 1) {
    if (!hasOwn.call(value, 0)) return null;
    const ask: unknown = value[0];
    if (!ask || typeof ask !== 'object') return null;
    const rec = ask as { surface?: unknown; show?: unknown; who?: unknown };
    const surface = rec.surface;
    const show = rec.show;
    const who = rec.who;
    if (typeof surface !== 'string' || (show !== 'video' && show !== 'face') || (who !== undefined && who !== 'each')) {
      return null;
    }
    const len = surface.length;
    if (len < 2 || len > 48) return null;
    const idx = askCacheIndex(surface, show);
    const cached = askCache[idx];
    if (cached !== undefined && cached.surface === surface && cached.show === show) {
      return singleAskCache[idx]!;
    }
    if (!isValidSurfaceId(surface)) return null;
    const entry: FrozenPictureAsk = Object.freeze({ surface, show, who: 'each' as const });
    const tuple = Object.freeze([entry] as const);
    askCache[idx] = entry;
    singleAskCache[idx] = tuple;
    return tuple;
  }

  // Deduplicate in stack locals and construct the result with an array literal (CreateDataProperty)
  // so inherited numeric accessors on Array.prototype can neither intercept writes nor defeat dedupe.
  let s0 = '';
  let s1 = '';
  let s2 = '';
  let e0: FrozenPictureAsk | undefined;
  let e1: FrozenPictureAsk | undefined;
  let e2: FrozenPictureAsk | undefined;
  let e3: FrozenPictureAsk | undefined;
  for (let i = 0; i < count; i++) {
    if (!hasOwn.call(value, i)) return null;
    const ask: unknown = value[i];
    if (!ask || typeof ask !== 'object') return null;
    const rec = ask as { surface?: unknown; show?: unknown; who?: unknown };
    const surface = rec.surface;
    const show = rec.show;
    const who = rec.who;
    if (typeof surface !== 'string' || (show !== 'video' && show !== 'face') || (who !== undefined && who !== 'each')) {
      return null;
    }
    if (i > 0 && (surface === s0 || (i > 1 && surface === s1) || (i > 2 && surface === s2))) return null;
    const entry = validateAndInternAsk(surface, show);
    if (entry === null) return null;
    if (i === 0) {
      s0 = surface;
      e0 = entry;
    } else if (i === 1) {
      s1 = surface;
      e1 = entry;
    } else if (i === 2) {
      s2 = surface;
      e2 = entry;
    } else {
      e3 = entry;
    }
  }
  if (count === 2) return Object.freeze([e0!, e1!]);
  if (count === 3) return Object.freeze([e0!, e1!, e2!]);
  return Object.freeze([e0!, e1!, e2!, e3!]);
}
