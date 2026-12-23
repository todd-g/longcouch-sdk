// General rollback-safe Live Moment Plugin Bus for Long Couch SDK.
// Receives confirmed gameplay moments (only AFTER rollback confirmation, never
// speculative frames), normalizes them into frozen envelopes, and lets up to 8
// fault-isolated plugins request safe presentation-side effects (banners,
// highlight clip marks, chimes, haptics, cards over the picture) without
// touching the emulator, camera/mic handles, or network sockets.
import type { ConfirmedEvent } from '../room/confirmed.mts';
import type { ExtensionMeta } from './manifest.mts';
import { cleanPictureAsks, type PictureAsk, type PicturesRequest } from './pictures.mts';

export type MomentDelivery = 'live' | 'history';

export interface ConfirmedMoment {
  readonly version: 1;
  readonly matchId: string;
  readonly roundId: string;
  readonly generation: number;
  readonly game: string;
  readonly seq: number;
  readonly frame: number;
  readonly roundStart: number;
  readonly delivery: MomentDelivery;
  readonly kind: string;
  readonly by: number | null;
  readonly byLabel: string | null;
  readonly on: number | null;
  readonly onLabel: string | null;
  readonly n: number | null;
  readonly event: Readonly<Record<string, unknown>>;
}

export interface BannerRequest {
  readonly pluginId: string;
  readonly text: string;
  readonly kind: string;
  readonly frame: number;
}

export interface ClipMarkRequest {
  readonly pluginId: string;
  readonly text: string;
  readonly kind: string;
  readonly frame: number;
}

export interface SoundRequest {
  readonly pluginId: string;
  readonly cue: string;
  readonly frame: number;
}

export interface HapticRequest {
  readonly pluginId: string;
  readonly kind: string;
  readonly frame: number;
}

/**
 * A card over the picture, as a
 * plugin asks for it: plain data. The plugin names seats; the host takes the
 * pictures, places the card and takes it down. It never hands the plugin a
 * camera, a stream or a pixel.
 */
export interface CardAsk {
  /** What it covers: one seat's part of the split screen, or the whole picture. */
  readonly over: Readonly<{ view: number }> | Readonly<{ picture: true }>;
  /**
   * Up to four seats to show, in order. `snap`: one still of the seat's camera, taken by the host just after the
   * moment and shown as a snapshot. `label`: a few words written on that snapshot ("Killer: Jo"), cut at 32 characters.
   */
  readonly show: ReadonlyArray<Readonly<{ seat: number; source: 'snap'; label?: string }>>;
  /** One line of words for the whole card, cleaned and capped like banner text. Optional. */
  readonly words?: string;
  /** What a seat with no picture becomes. `black`: a black box, with no photo or initials in its place. */
  readonly missing?: 'black';
  /** The later confirmed moment that ends it: its kind, and the seat it is about (null: any seat). */
  readonly until?: Readonly<{ kind: string; on: number | null }> | null;
  /** The longest it stays up, in seconds (clamped to 2..30, default 10). */
  readonly longest?: number;
}

export interface CardRequest {
  readonly pluginId: string;
  readonly frame: number;
  readonly seq: number;
  /** The moment that asked for it. */
  readonly kind: string;
  readonly over: Readonly<{ view: number }> | Readonly<{ picture: true }>;
  readonly show: ReadonlyArray<Readonly<{ seat: number; source: 'snap'; label: string | null }>>;
  /** Empty when the card has no line of its own. */
  readonly words: string;
  readonly missing: 'black';
  readonly until: Readonly<{ kind: string; on: number | null }> | null;
  readonly longestMs: number;
}

export interface MomentPluginContext {
  banner(text: string, kind?: string): boolean;
  clipMark(label: string, kind?: string): boolean;
  sound(cue?: string): boolean;
  haptic(kind?: string): boolean;
  card(ask: CardAsk): boolean;
}

export interface MomentPlugin {
  readonly id: string;
  readonly meta?: ExtensionMeta;
  /**
   * Pictures to keep painted in the game while the plugin is on (./pictures.mts): each names a surface and what
   * goes on it. Read once, when the plugin joins the bus.
   */
  readonly pictures?: readonly PictureAsk[];
  onRoundStart?(roundStart: number): void;
  onMoment(moment: ConfirmedMoment, ctx: MomentPluginContext): void;
  close?(): void;
}

export interface MomentPluginHostOptions {
  readonly matchId: string;
  readonly game: string;
  readonly generation?: number;
  readonly maxPlugins?: number;
  readonly actorLabel?: (port: number, frame: number) => string | null;
  readonly onBanner?: (req: BannerRequest) => void;
  readonly onClipMark?: (req: ClipMarkRequest) => void;
  readonly onSound?: (req: SoundRequest) => void;
  readonly onHaptic?: (req: HapticRequest) => void;
  readonly onCard?: (req: CardRequest) => void;
  /** A plugin that joined the bus wants pictures painted in the game until it leaves (onRetire). */
  readonly onPictures?: (req: PicturesRequest) => void;
  /** Every moment accepted as live, in order, before any plugin sees it (the card layer ends cards on these). */
  readonly onLive?: (moment: ConfirmedMoment) => void;
  /** A plugin left the bus (switched off, replaced, retired after a fault, or the bus closed): drop what it asked for that is still showing. */
  readonly onRetire?: (pluginId: string) => void;
}

const MAX_TEXT_LEN = 140;
export const CARD_LONGEST_DEFAULT_S = 10;
export const CARD_LONGEST_MIN_S = 2;
export const CARD_LONGEST_MAX_S = 30;
const CARD_MAX_FACES = 4;
const CARD_LABEL_LEN = 32;
const KIND_RE = /^[a-z][a-z0-9.-]{0,31}$/;

/** Longest text looked at before it is cut: whitespace is folded in this much, never in a whole long string. */
const MAX_TEXT_SCAN = 4096;

/** `text` cut to `length` units, never between the two halves of one code point. */
function cutUnits(text: string, length: number): string {
  const cut = text.slice(0, length);
  const last = cut.charCodeAt(cut.length - 1);
  return text.length > length && last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

let graphemes: Intl.Segmenter | null | undefined;

function getGraphemes(): Intl.Segmenter | null {
  if (graphemes === undefined) {
    graphemes =
      typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
        ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        : null;
  }
  return graphemes;
}

/**
 * `text` cut to at most `length` units, never through the middle of what a person sees as one character:
 * a flag, a thumbs-up with a skin tone and a letter with an accent are each several units long.
 */
function cutText(text: string, length: number): string {
  if (text.length <= length) return text;
  const seg = getGraphemes();
  if (!seg) return cutUnits(text, length);
  // A little past the cut is enough to see whether a character straddles it.
  let end = 0;
  for (const part of seg.segment(cutUnits(text, length + 32))) {
    const next = part.index + part.segment.length;
    if (next > length) break;
    end = next;
  }
  return text.slice(0, end);
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const len = value.length;
  if (len === 0) return null;
  // Fast path: already-clean printable ASCII within MAX_TEXT_LEN with no leading,
  // trailing, or repeated spaces needs no regex or grapheme segmentation.
  if (len <= MAX_TEXT_LEN) {
    const first = value.charCodeAt(0);
    const last = value.charCodeAt(len - 1);
    if (first > 0x20 && first <= 0x7e && last > 0x20 && last <= 0x7e) {
      let clean = true;
      let prevSpace = false;
      for (let i = 1; i < len - 1; i++) {
        const c = value.charCodeAt(i);
        if (c === 0x20) {
          if (prevSpace) {
            clean = false;
            break;
          }
          prevSpace = true;
        } else if (c < 0x20 || c > 0x7e) {
          clean = false;
          break;
        } else {
          prevSpace = false;
        }
      }
      if (clean) return value;
    }
  }
  const trimmed = cutUnits(value, MAX_TEXT_SCAN).replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  return cutText(trimmed, MAX_TEXT_LEN) || null;
}

function validPort(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 15 ? value : null;
}

function safeCall(fn: (() => void) | undefined): void {
  if (!fn) return;
  try {
    fn();
  } catch {}
}

/**
 * A frozen copy of plain data, all the way down: what a plugin is handed is
 * never the object the room goes on to publish, so a plugin can't change a
 * result by writing to its moment. Anything that isn't plain data becomes null.
 */
function frozenCopy(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object' || depth > 12) return null;
  if (Array.isArray(value)) {
    const len = value.length;
    const copy = new Array<unknown>(len);
    for (let i = 0; i < len; i++) copy[i] = frozenCopy(value[i], depth + 1);
    return Object.freeze(copy);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const out: Record<string, unknown> = {};
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    const v = rec[key];
    if (v === null || typeof v === 'string' || typeof v === 'boolean') {
      out[key] = v;
    } else if (typeof v === 'number') {
      out[key] = Number.isFinite(v) ? v : null;
    } else {
      out[key] = frozenCopy(v, depth + 1);
    }
  }
  return Object.freeze(out);
}

const NOOP_FALSE = () => false;
const HISTORY_CTX: MomentPluginContext = Object.freeze({
  banner: NOOP_FALSE,
  clipMark: NOOP_FALSE,
  sound: NOOP_FALSE,
  haptic: NOOP_FALSE,
  card: NOOP_FALSE,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * A plugin's card ask as host data, or null when anything in it is wrong.
 * Never throws. Each property is read exactly once, into a local, and the
 * copy is built from those locals: a getter or proxy can't pass the check
 * with one value and hand over another. Unknown keys are ignored.
 */
export function cleanCardAsk(
  ask: unknown,
): Omit<CardRequest, 'pluginId' | 'frame' | 'seq' | 'kind'> | null {
  try {
    if (!isRecord(ask)) return null;
    const rawOver = ask.over;
    const rawShow = ask.show;
    const rawWords = ask.words;
    const rawMissing = ask.missing;
    const rawUntil = ask.until;
    const rawLongest = ask.longest;

    if (!isRecord(rawOver)) return null;
    const overHasView = 'view' in rawOver;
    const overHasPicture = 'picture' in rawOver;
    const rawPicture = overHasPicture ? rawOver.picture : undefined;
    const rawView = overHasView ? rawOver.view : undefined;
    let over: CardRequest['over'];
    if (rawPicture === true && !overHasView) over = Object.freeze({ picture: true as const });
    else if (!overHasPicture && validPort(rawView) !== null) over = Object.freeze({ view: rawView as number });
    else return null;

    // Walked by index, up to the limit: no iterator of the plugin's runs.
    if (!Array.isArray(rawShow)) return null;
    const length: unknown = rawShow.length;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 1 || length > CARD_MAX_FACES) return null;
    let seatMask = 0;
    const show: Array<Readonly<{ seat: number; source: 'snap'; label: string | null }>> = new Array(length);
    for (let i = 0; i < length; i++) {
      const face: unknown = rawShow[i];
      if (!isRecord(face)) return null;
      const rawSource = face.source;
      const rawSeat = face.seat;
      const rawLabel = face.label;
      if (rawSource !== 'snap') return null;
      const seat = validPort(rawSeat);
      if (seat === null) return null;
      const bit = 1 << seat;
      if ((seatMask & bit) !== 0) return null;
      seatMask |= bit;
      // Left out is fine; given, it has to be words.
      let label: string | null = null;
      if (rawLabel !== undefined) {
        const clean = cleanText(rawLabel);
        if (!clean) return null;
        label = cutText(clean, CARD_LABEL_LEN).trimEnd();
        if (!label) return null;
      }
      show[i] = Object.freeze({ seat, source: 'snap' as const, label });
    }

    let words = '';
    if (rawWords !== undefined) {
      const clean = cleanText(rawWords);
      if (!clean) return null;
      words = clean;
    }
    if (rawMissing !== undefined && rawMissing !== 'black') return null;

    let until: CardRequest['until'] = null;
    if (rawUntil !== undefined && rawUntil !== null) {
      if (!isRecord(rawUntil)) return null;
      const rawKind = rawUntil.kind;
      const rawOn = rawUntil.on;
      if (typeof rawKind !== 'string' || !KIND_RE.test(rawKind)) return null;
      const on = rawOn === null || rawOn === undefined ? null : validPort(rawOn);
      if (on === null && rawOn !== null && rawOn !== undefined) return null;
      until = Object.freeze({ kind: rawKind, on });
    }

    let longest = CARD_LONGEST_DEFAULT_S;
    if (rawLongest !== undefined) {
      if (typeof rawLongest !== 'number' || !Number.isFinite(rawLongest)) return null;
      longest = Math.min(CARD_LONGEST_MAX_S, Math.max(CARD_LONGEST_MIN_S, rawLongest));
    }
    return {
      over,
      show: Object.freeze(show),
      words,
      missing: 'black',
      until,
      longestMs: Math.round(longest * 1000),
    };
  } catch {
    // A getter that throws, a proxy: the ask is wrong.
    return null;
  }
}

interface PluginEntry {
  readonly id: string;
  readonly plugin: MomentPlugin;
  alive: boolean;
}

interface LiveBusHandle {
  isClosed(): boolean;
  onAction(): void;
  readonly onBanner?: (request: BannerRequest) => void;
  readonly onClipMark?: (request: ClipMarkRequest) => void;
  readonly onSound?: (request: SoundRequest) => void;
  readonly onHaptic?: (request: HapticRequest) => void;
  readonly onCard?: (request: CardRequest) => void;
}

let closeLiveContext!: (ctx: LiveMomentContext) => void;

// Tamper-proof per-delivery context using ES2022 private fields and lazy
// prototype getters: plugins that do not invoke actions allocate zero closures,
// destructured methods (`const { banner } = ctx`) remain bound to this single
// delivery, and stashed references expire immediately when `onMoment` returns.
class LiveMomentContext implements MomentPluginContext {
  #bus: LiveBusHandle;
  #entry: PluginEntry;
  #envelope: ConfirmedMoment;
  #open = true;
  #did = 0;

  static {
    closeLiveContext = (ctx) => {
      ctx.#open = false;
    };
  }

  constructor(bus: LiveBusHandle, entry: PluginEntry, envelope: ConfirmedMoment) {
    this.#bus = bus;
    this.#entry = entry;
    this.#envelope = envelope;
  }

  get banner(): MomentPluginContext['banner'] {
    const self = this;
    return (text, kind) => {
      if (!self.#open || (self.#did & 1) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      const clean = cleanText(text);
      if (!clean) return false;
      self.#did |= 1;
      self.#bus.onAction();
      const cb = self.#bus.onBanner;
      if (cb) {
        const cleanKind = kind === undefined ? 'plugin' : (cleanText(kind) ?? 'plugin');
        try {
          cb({ pluginId: self.#entry.id, text: clean, kind: cleanKind, frame: self.#envelope.frame });
        } catch {}
      }
      return true;
    };
  }

  get clipMark(): MomentPluginContext['clipMark'] {
    const self = this;
    return (label, kind) => {
      if (!self.#open || (self.#did & 2) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      const clean = cleanText(label);
      if (!clean) return false;
      self.#did |= 2;
      self.#bus.onAction();
      const cb = self.#bus.onClipMark;
      if (cb) {
        const cleanKind = kind === undefined ? 'plugin' : (cleanText(kind) ?? 'plugin');
        try {
          cb({ pluginId: self.#entry.id, text: clean, kind: cleanKind, frame: self.#envelope.frame });
        } catch {}
      }
      return true;
    };
  }

  get sound(): MomentPluginContext['sound'] {
    const self = this;
    return (cue) => {
      if (!self.#open || (self.#did & 4) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      self.#did |= 4;
      self.#bus.onAction();
      const cb = self.#bus.onSound;
      if (cb) {
        const cleanCue = cue === undefined ? 'chime' : (cleanText(cue) ?? 'chime');
        try {
          cb({ pluginId: self.#entry.id, cue: cleanCue, frame: self.#envelope.frame });
        } catch {}
      }
      return true;
    };
  }

  get haptic(): MomentPluginContext['haptic'] {
    const self = this;
    return (kind) => {
      if (!self.#open || (self.#did & 8) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      self.#did |= 8;
      self.#bus.onAction();
      const cb = self.#bus.onHaptic;
      if (cb) {
        const cleanKind = kind === undefined ? 'moment' : (cleanText(kind) ?? 'moment');
        try {
          cb({ pluginId: self.#entry.id, kind: cleanKind, frame: self.#envelope.frame });
        } catch {}
      }
      return true;
    };
  }

  get card(): MomentPluginContext['card'] {
    const self = this;
    return (ask) => {
      if (!self.#open || (self.#did & 16) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      const clean = cleanCardAsk(ask);
      // Checked again: reading the ask can run the plugin's own code, which may have asked already.
      if (!clean || !self.#open || (self.#did & 16) !== 0 || !self.#entry.alive || self.#bus.isClosed()) return false;
      self.#did |= 16;
      self.#bus.onAction();
      const cb = self.#bus.onCard;
      if (cb) {
        const env = self.#envelope;
        const req: CardRequest = Object.freeze({
          pluginId: self.#entry.id,
          frame: env.frame,
          seq: env.seq,
          kind: env.kind,
          ...clean,
        });
        try {
          cb(req);
        } catch {}
      }
      return true;
    };
  }
}
Object.freeze(LiveMomentContext.prototype);

export function createMomentPlugins(options: MomentPluginHostOptions) {
  const {
    matchId,
    game,
    generation = 1,
    maxPlugins = 8,
    actorLabel,
    onBanner,
    onClipMark,
    onSound,
    onHaptic,
    onCard,
    onPictures,
    onLive,
    onRetire,
  } = options;

  const plugins = new Map<string, PluginEntry>();
  // Immutable snapshot rebuilt only when plugins are registered or retired,
  // preserving iteration-snapshot semantics with zero per-moment array copies.
  let pluginSnapshot: readonly PluginEntry[] = [];
  let snapshotDirty = false;
  let closed = false;
  let lastSeq = 0;
  let roundStart = -1;
  let roundIdStr = '-1';
  let faults = 0;
  let delivered = 0;
  let actions = 0;

  const liveBus: LiveBusHandle = {
    isClosed: () => closed,
    onAction() {
      actions++;
    },
    onBanner,
    onClipMark,
    onSound,
    onHaptic,
    onCard,
  };

  function getPluginSnapshot(): readonly PluginEntry[] {
    if (snapshotDirty) {
      pluginSnapshot = Array.from(plugins.values());
      snapshotDirty = false;
    }
    return pluginSnapshot;
  }

  function resolveLabel(port: number | null, frame: number): string | null {
    if (port === null) return null;
    if (!actorLabel) return 'Player ' + (port + 1);
    try {
      return actorLabel(port, frame) ?? null;
    } catch {
      return null;
    }
  }

  function retire(id: string): void {
    const entry = plugins.get(id);
    if (!entry) return;
    entry.alive = false;
    plugins.delete(id);
    snapshotDirty = true;
    safeCall(() => entry.plugin.close?.());
    safeCall(() => onRetire?.(id));
  }

  function register(plugin: MomentPlugin): (() => void) | null {
    if (closed || !plugin || typeof plugin.id !== 'string' || !plugin.id.trim() || typeof plugin.onMoment !== 'function') {
      return null;
    }
    if (!plugins.has(plugin.id) && plugins.size >= maxPlugins) return null;
    if (plugins.has(plugin.id)) retire(plugin.id);
    const entry: PluginEntry = { id: plugin.id, plugin, alive: true };
    plugins.set(plugin.id, entry);
    snapshotDirty = true;
    if (roundStart >= 0 && plugin.onRoundStart) {
      try {
        plugin.onRoundStart(roundStart);
      } catch {
        faults++;
        retire(plugin.id);
        return null;
      }
    }
    // Its pictures, read once. A list that is wrong is refused whole and the plugin stays on (LLP 0002 D2).
    // Reading it runs the plugin's code (a getter on the list or on an ask): a throw anywhere in it retires the plugin.
    let asks: PicturesRequest['asks'] | null = null;
    try {
      const wanted: unknown = plugin.pictures;
      if (wanted !== undefined) asks = cleanPictureAsks(wanted);
    } catch {
      faults++;
      retire(plugin.id);
      return null;
    }
    if (asks) {
      actions++;
      const req: PicturesRequest = Object.freeze({ pluginId: plugin.id, asks });
      safeCall(() => onPictures?.(req));
    }
    return () => {
      if (plugins.get(plugin.id) === entry) retire(plugin.id);
    };
  }

  function receive(message: ConfirmedEvent, delivery: MomentDelivery = 'live'): ConfirmedMoment | null {
    if (closed || !message || typeof message !== 'object') return null;
    if (
      !Number.isSafeInteger(message.seq) ||
      message.seq <= lastSeq ||
      !Number.isSafeInteger(message.roundStart) ||
      message.roundStart < 0 ||
      message.roundStart < roundStart ||
      !Number.isSafeInteger(message.frame) ||
      message.frame < message.roundStart
    ) {
      return null;
    }
    const rawEvent = message.event;
    if (!rawEvent || typeof rawEvent !== 'object' || typeof rawEvent.kind !== 'string' || !rawEvent.kind) {
      return null;
    }

    const newRound = message.roundStart > roundStart;
    if (newRound) {
      roundStart = message.roundStart;
      roundIdStr = String(roundStart);
      const entries = getPluginSnapshot();
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        if (!entry.plugin.onRoundStart) continue;
        try {
          entry.plugin.onRoundStart(roundStart);
        } catch {
          faults++;
          retire(entry.id);
        }
      }
    }

    lastSeq = message.seq;
    const rawRecord = rawEvent as Record<string, unknown>;
    const by = validPort(rawRecord.by);
    const on = validPort(rawRecord.on);
    const n = typeof rawRecord.n === 'number' && Number.isFinite(rawRecord.n) ? rawRecord.n : null;

    const envelope: ConfirmedMoment = Object.freeze({
      version: 1,
      matchId,
      roundId: roundIdStr,
      generation,
      game,
      seq: message.seq,
      frame: message.frame,
      roundStart,
      delivery,
      kind: rawEvent.kind,
      by,
      byLabel: resolveLabel(by, message.frame),
      on,
      onLabel: resolveLabel(on, message.frame),
      n,
      event: frozenCopy(rawRecord) as Readonly<Record<string, unknown>>,
    });

    delivered++;
    // @ref LLP 0001#d5 — replaying the past updates what a plugin knows and shows nothing
    const live = delivery === 'live';
    if (live && onLive) {
      try {
        onLive(envelope);
      } catch {}
    }

    const entries = getPluginSnapshot();
    if (!live) {
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        try {
          entry.plugin.onMoment(envelope, HISTORY_CTX);
        } catch {
          faults++;
          retire(entry.id);
        }
      }
      return envelope;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      const ctx = new LiveMomentContext(liveBus, entry, envelope);
      try {
        entry.plugin.onMoment(envelope, ctx);
      } catch {
        faults++;
        retire(entry.id);
      } finally {
        closeLiveContext(ctx);
      }
    }

    return envelope;
  }

  return {
    register,
    unregister(id: string) {
      if (!plugins.has(id)) return false;
      retire(id);
      return true;
    },
    receive,
    list: () => [...plugins.keys()],
    stats: () => ({ plugins: plugins.size, faults, delivered, actions }),
    close() {
      if (closed) return;
      closed = true;
      for (const id of [...plugins.keys()]) retire(id);
    },
  };
}
