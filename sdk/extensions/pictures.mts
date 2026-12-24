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

// Kept as separate monomorphic loops per TypedArray element kind so V8 TurboFan
// avoids polymorphic element-kind checks when callers mix Uint8Array, Uint8ClampedArray,
// and plain ArrayLike<number> buffers.
function hashUint8Array(data: Uint8Array): string {
  let h = 2166136261 | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 7;
  for (; i < limit; i += 8) {
    h = Math.imul(h ^ data[i]!, 16777619);
    h = Math.imul(h ^ data[i + 1]!, 16777619);
    h = Math.imul(h ^ data[i + 2]!, 16777619);
    h = Math.imul(h ^ data[i + 3]!, 16777619);
    h = Math.imul(h ^ data[i + 4]!, 16777619);
    h = Math.imul(h ^ data[i + 5]!, 16777619);
    h = Math.imul(h ^ data[i + 6]!, 16777619);
    h = Math.imul(h ^ data[i + 7]!, 16777619);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

function hashUint8ClampedArray(data: Uint8ClampedArray): string {
  let h = 2166136261 | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 7;
  for (; i < limit; i += 8) {
    h = Math.imul(h ^ data[i]!, 16777619);
    h = Math.imul(h ^ data[i + 1]!, 16777619);
    h = Math.imul(h ^ data[i + 2]!, 16777619);
    h = Math.imul(h ^ data[i + 3]!, 16777619);
    h = Math.imul(h ^ data[i + 4]!, 16777619);
    h = Math.imul(h ^ data[i + 5]!, 16777619);
    h = Math.imul(h ^ data[i + 6]!, 16777619);
    h = Math.imul(h ^ data[i + 7]!, 16777619);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

function hashArrayLike(data: ArrayLike<number>): string {
  let h = 2166136261 | 0;
  const len = data.length;
  let i = 0;
  const limit = len - 3;
  for (; i < limit; i += 4) {
    h = Math.imul(h ^ data[i]!, 16777619);
    h = Math.imul(h ^ data[i + 1]!, 16777619);
    h = Math.imul(h ^ data[i + 2]!, 16777619);
    h = Math.imul(h ^ data[i + 3]!, 16777619);
  }
  for (; i < len; i++) h = Math.imul(h ^ data[i]!, 16777619);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** A texture's name: FNV-1a over its RGBA8 bytes. The same on every device, for the same game. */
export function pixelHash(data: ArrayLike<number>): string {
  if (data instanceof Uint8Array) return hashUint8Array(data);
  if (data instanceof Uint8ClampedArray) return hashUint8ClampedArray(data);
  return hashArrayLike(data);
}

const MAX_ASKS = 4;

// Exact ASCII equivalents of /^[a-z0-9][a-z0-9.-]{1,47}$/, /^[a-z][a-z0-9-]{0,23}$/, and /^[0-9a-f]{8}$/.
function isValidSurfaceId(s: string): boolean {
  const len = s.length;
  if (len < 2 || len > 48) return false;
  const c0 = s.charCodeAt(0);
  if (!((c0 >= 97 && c0 <= 122) || (c0 >= 48 && c0 <= 57))) return false;
  for (let i = 1; i < len; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 46 || c === 45)) return false;
  }
  return true;
}

function isValidScreenOrWho(s: string): boolean {
  const len = s.length;
  if (len < 1 || len > 24) return false;
  const c0 = s.charCodeAt(0);
  if (c0 < 97 || c0 > 122) return false;
  for (let i = 1; i < len; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) return false;
  }
  return true;
}

function isValidPixelsHex(s: string): boolean {
  if (typeof s !== 'string' || s.length !== 8) return false;
  for (let i = 0; i < 8; i++) {
    const c = s.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function isWhole(n: number, low: number, high: number): boolean {
  return Number.isInteger(n) && n >= low && n <= high;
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

const BY_ID: ReadonlyMap<string, PictureSurface> = new Map(SURFACES.map((s) => [s.id, s]));

/** A surface by id, for the game being played: null when there is none or it belongs to another game. */
export function pictureSurface(id: string, game: string): PictureSurface | null {
  const surface = typeof id === 'string' ? BY_ID.get(id) : undefined;
  return surface && surface.game === game ? surface : null;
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
  // Deduplicate in stack locals and construct the result with an array literal (CreateDataProperty)
  // so inherited numeric accessors on Array.prototype can neither intercept writes nor defeat dedupe.
  let s0 = '';
  let s1 = '';
  let s2 = '';
  let e0: Readonly<{ surface: string; show: PictureShow; who: PictureWho }> | undefined;
  let e1: Readonly<{ surface: string; show: PictureShow; who: PictureWho }> | undefined;
  let e2: Readonly<{ surface: string; show: PictureShow; who: PictureWho }> | undefined;
  let e3: Readonly<{ surface: string; show: PictureShow; who: PictureWho }> | undefined;
  for (let i = 0; i < count; i++) {
    if (!Object.hasOwn(value, i)) return null;
    const ask: unknown = value[i];
    if (!ask || typeof ask !== 'object') return null;
    const rec = ask as { surface?: unknown; show?: unknown; who?: unknown };
    const surface = rec.surface;
    const show = rec.show;
    const who = rec.who;
    if (typeof surface !== 'string' || !isValidSurfaceId(surface)) return null;
    if (i > 0 && (surface === s0 || (i > 1 && surface === s1) || (i > 2 && surface === s2))) return null;
    if (show !== 'video' && show !== 'face') return null;
    if (who !== undefined && who !== 'each') return null;
    const entry = Object.freeze({ surface, show, who: 'each' as const });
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
  if (count === 1) return Object.freeze([e0!]);
  if (count === 2) return Object.freeze([e0!, e1!]);
  if (count === 3) return Object.freeze([e0!, e1!, e2!]);
  return Object.freeze([e0!, e1!, e2!, e3!]);
}
