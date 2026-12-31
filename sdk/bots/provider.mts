// Host-side Bot controller provider.
// Enforces:
// - one explicitly assigned seat per bot endpoint, with independent monotonic per-seat generations
// - at most one outstanding decision per seat
// - bounded plain role-filtered observations (never raw game memory)
// - per-frame deadlines with non-blocking collection and neutral fallback on slow, missing, invalid, or crashed bots
// - rejection of spoofed seats, stale generations, stale/late frames, duplicates, and out-of-range pads
// - automatic disabling of stuck/misbehaving bots so a human can reclaim the seat
// - input history recording so rollback and replay reuse chosen pads without rerunning bots
// - deterministic cleanup of listeners, timers, and Worker endpoints
import {
  DEFAULT_CONTROL_LIMITS,
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  isFrameIndex,
  isObservationView,
  isSlot,
  isValidSchemaName,
  parseBotEnvelope,
  resolveObservationBounds,
  validateControlLimits,
  validateObservation,
  validatePadInput,
  type BotEndpoint,
  type BotMessageListener,
  type BotMode,
  type BotObservation,
  type ControlLimits,
  type ObservationBounds,
  type ObservationView,
  type PadInput,
  type ParsedBotEnvelope,
  type Slot,
} from './protocol.mts';
import {
  type BotInputRecorder,
  type BotInputTape,
  type InputSource,
  type RecordedInput,
} from './replay.mts';
import {
  UNMATCHED_BOT_INPUT,
  extractMatchingBotInputRawPad,
  validateObservationDirect,
  validatePadDirect,
} from './protocol-internal.mts';
import { lastTrustedBotReply } from './inspect-internal.mts';
import { createInternalInputRecorder, type InternalBotInputRecorder } from './recorder-core.mts';

export type SeatStatus = 'unassigned' | 'active' | 'disabled' | 'crashed';

export interface SeatStats {
  readonly dispatched: number;
  readonly accepted: number;
  readonly timeouts: number;
  readonly lateReplies: number;
  readonly staleFrames: number;
  readonly staleGenerations: number;
  readonly spoofedSeats: number;
  readonly duplicateReplies: number;
  readonly invalidPads: number;
  readonly malformedMessages: number;
  readonly crashes: number;
}

export interface SeatSnapshot {
  readonly seat: Slot;
  readonly status: SeatStatus;
  readonly generation: number;
  readonly ready: boolean;
  readonly botName: string | null;
  readonly botMode: BotMode | null;
  readonly playerViewOnly: boolean | null;
  readonly hasPending: boolean;
  readonly pendingFrame: number | null;
  readonly consecutiveTimeouts: number;
  readonly consecutiveInvalid: number;
  readonly disabledReason: string | null;
  readonly stats: SeatStats;
}

export interface BotProviderOptions {
  /** Monotonic millisecond clock. Defaults to performance.now(). */
  readonly clock?: () => number;
  /** Default per-frame deadline in milliseconds (default: 12). */
  readonly defaultDeadlineMs?: number;
  /** Auto-disable a seat after this many consecutive missed deadlines (default: 8). */
  readonly maxConsecutiveTimeouts?: number;
  /** Auto-disable a seat after this many consecutive invalid/spoofed replies (default: 8). */
  readonly maxConsecutiveInvalid?: number;
  /** Observation size/structure bounds (always finite and bounded). */
  readonly observationBounds?: Partial<ObservationBounds>;
  /** Optional external recorder; a fresh internal recorder is created if omitted. */
  readonly recorder?: BotInputRecorder;
}

export interface SeatBotConfig {
  readonly endpoint: BotEndpoint;
  readonly observationSchema: string;
  readonly view?: ObservationView;
  readonly controls?: ControlLimits;
  readonly deadlineMs?: number;
  readonly maxConsecutiveTimeouts?: number;
  readonly maxConsecutiveInvalid?: number;
}

export interface DispatchRequest {
  readonly sourceFrame: number;
  readonly targetFrame: number;
  readonly observation: BotObservation;
  /** Optional per-frame deadline override in ms. */
  readonly deadlineMs?: number;
}

export type DispatchFailureReason =
  | 'closed'
  | 'unassigned'
  | 'disabled'
  | 'crashed'
  | 'invalid-frame'
  | 'invalid-deadline'
  | 'invalid-observation'
  | 'schema-mismatch'
  | 'view-mismatch'
  | 'pending-exists'
  | 'already-recorded'
  | 'post-failed';

export type DispatchResult =
  | {
      readonly ok: true;
      readonly seat: Slot;
      readonly generation: number;
      readonly targetFrame: number;
      readonly deadlineAt: number;
    }
  | {
      readonly ok: false;
      readonly seat: Slot;
      readonly reason: DispatchFailureReason;
      readonly detail?: string;
    };

export interface FrameDecision extends RecordedInput {
  readonly replayed: boolean;
}

export interface CollectedFrame {
  readonly frame: number;
  readonly pads: Partial<Record<Slot, Readonly<PadInput>>>;
  readonly decisions: readonly FrameDecision[];
}

export interface BotControllerProvider {
  readonly recorder: BotInputRecorder;
  assignSeat(seat: Slot, config: SeatBotConfig): { readonly seat: Slot; readonly generation: number };
  releaseSeat(seat: Slot, reason?: string): Promise<void>;
  disableSeat(seat: Slot, reason: string): Promise<void>;
  dispatch(seat: Slot, request: DispatchRequest): DispatchResult;
  collect(seat: Slot, targetFrame: number): FrameDecision;
  collectFrame(targetFrame: number, seats?: readonly Slot[]): CollectedFrame;
  waitForFrame(targetFrame: number, seats?: readonly Slot[]): Promise<void>;
  recordedPad(seat: Slot, frame: number): RecordedInput | null;
  seatInfo(seat: Slot): SeatSnapshot;
  exportTape(): BotInputTape;
  close(): Promise<void>;
}

interface PendingDecision {
  sourceFrame: number;
  targetFrame: number;
  sentAt: number;
  deadlineAt: number;
  accepted: Readonly<PadInput> | null;
  rejectedReason: string | null;
  late: boolean;
}

interface MutableStats {
  dispatched: number;
  accepted: number;
  timeouts: number;
  lateReplies: number;
  staleFrames: number;
  staleGenerations: number;
  spoofedSeats: number;
  duplicateReplies: number;
  invalidPads: number;
  malformedMessages: number;
  crashes: number;
}

interface MutableSeatState {
  readonly seat: Slot;
  status: SeatStatus;
  generation: number;
  endpoint: BotEndpoint | null;
  unsubscribers: (() => void)[];
  controls: ControlLimits;
  observationSchema: string | null;
  view: ObservationView;
  deadlineMs: number;
  maxConsecutiveTimeouts: number;
  maxConsecutiveInvalid: number;
  ready: boolean;
  botName: string | null;
  botMode: BotMode | null;
  playerViewOnly: boolean | null;
  pending: PendingDecision | null;
  consecutiveTimeouts: number;
  consecutiveInvalid: number;
  disabledReason: string | null;
  readonly timedOutFrames: Set<number>;
  readonly stats: MutableStats;
  waiters: Set<() => void> | null;
}

const ALL_SEATS: readonly Slot[] = [0, 1, 2, 3];
const MAX_TIMED_OUT_HISTORY = 64;

function assertPositiveInt(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function assertDeadline(value: number, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return value;
}

function readStatus(state: { readonly status: SeatStatus }): SeatStatus {
  return state.status;
}

function createEmptyStats(): MutableStats {
  return {
    dispatched: 0,
    accepted: 0,
    timeouts: 0,
    lateReplies: 0,
    staleFrames: 0,
    staleGenerations: 0,
    spoofedSeats: 0,
    duplicateReplies: 0,
    invalidPads: 0,
    malformedMessages: 0,
    crashes: 0,
  };
}

export function createBotControllerProvider(options: BotProviderOptions = {}): BotControllerProvider {
  const clock = options.clock ?? (() => performance.now());
  const defaultDeadlineMs = assertDeadline(options.defaultDeadlineMs ?? 12, 'defaultDeadlineMs');
  const defaultMaxTimeouts = assertPositiveInt(options.maxConsecutiveTimeouts ?? 8, 'maxConsecutiveTimeouts');
  const defaultMaxInvalid = assertPositiveInt(options.maxConsecutiveInvalid ?? 8, 'maxConsecutiveInvalid');
  const bounds: ObservationBounds = resolveObservationBounds(options.observationBounds);
  const internalRecorder: InternalBotInputRecorder | null = options.recorder ? null : createInternalInputRecorder();
  const recorder: BotInputRecorder = options.recorder ?? {
    record: internalRecorder!.record,
    has: internalRecorder!.has,
    padFor: internalRecorder!.padFor,
    exportTape: internalRecorder!.exportTape,
  };

  let closed = false;
  const pendingCleanups = new Set<Promise<void>>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  // One endpoint drives one seat: a shared endpoint would cross-deliver replies
  // (spoof strikes against the other seat) and one seat's teardown would
  // terminate the other's bot.
  const boundEndpoints = new Map<BotEndpoint, Slot>();

  const seats: [MutableSeatState, MutableSeatState, MutableSeatState, MutableSeatState] = [
    makeSeat(0),
    makeSeat(1),
    makeSeat(2),
    makeSeat(3),
  ];

  function makeSeat(seat: Slot): MutableSeatState {
    return {
      seat,
      status: 'unassigned',
      generation: 0,
      endpoint: null,
      unsubscribers: [],
      controls: DEFAULT_CONTROL_LIMITS,
      observationSchema: null,
      view: 'player',
      deadlineMs: defaultDeadlineMs,
      maxConsecutiveTimeouts: defaultMaxTimeouts,
      maxConsecutiveInvalid: defaultMaxInvalid,
      ready: false,
      botName: null,
      botMode: null,
      playerViewOnly: null,
      pending: null,
      consecutiveTimeouts: 0,
      consecutiveInvalid: 0,
      disabledReason: null,
      timedOutFrames: new Set(),
      stats: createEmptyStats(),
      waiters: null,
    };
  }

  function requireSeat(seat: Slot): MutableSeatState {
    if (!isSlot(seat)) throw new RangeError(`Invalid seat: ${String(seat)}`);
    return seats[seat];
  }

  function notifyWaiters(state: MutableSeatState) {
    const waiters = state.waiters;
    if (waiters === null) return;
    for (const wake of waiters) wake();
  }

  function commitDecision(
    seat: Slot,
    targetFrame: number,
    pad: Readonly<PadInput>,
    source: InputSource,
    generation: number,
  ): FrameDecision {
    if (internalRecorder !== null) {
      const savedPad = internalRecorder.recordTrusted(seat, targetFrame, generation, pad, source);
      return Object.freeze({ seat, frame: targetFrame, generation, pad: savedPad, source, replayed: false });
    }
    const recorded = recorder.record({ seat, frame: targetFrame, generation, pad, source });
    return Object.freeze({ ...recorded, replayed: false });
  }

  function collectSeatUnrecorded(seat: Slot, state: MutableSeatState, targetFrame: number): FrameDecision {
    const pending = state.pending;
    if (
      state.status === 'active' &&
      pending !== null &&
      pending.targetFrame === targetFrame &&
      pending.accepted !== null
    ) {
      const generation = state.generation;
      const accepted = pending.accepted;
      state.pending = null;
      state.consecutiveTimeouts = 0;
      state.consecutiveInvalid = 0;
      state.stats.accepted += 1;
      if (state.waiters !== null && state.waiters.size > 0) notifyWaiters(state);
      return commitDecision(seat, targetFrame, accepted, 'bot', generation);
    }
    if (state.status !== 'active') {
      if (state.status === 'unassigned') {
        return commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-unassigned', state.generation);
      }
      if (state.status === 'disabled') {
        return commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-disabled', state.generation);
      }
      return commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-crashed', state.generation);
    }

    if (!pending || pending.targetFrame > targetFrame) {
      return commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-missing', state.generation);
    }

    const generation = state.generation;
    const pendingTargetFrame = pending.targetFrame;
    const pendingAccepted = pending.accepted;
    const pendingRejectedReason = pending.rejectedReason;
    state.pending = null;
    notifyWaiters(state);

    if (pendingTargetFrame < targetFrame) {
      // Collection advanced past the outstanding decision. Never apply its
      // response to another tick, or leave the seat blocked on that request.
      if (
        internalRecorder !== null
          ? !internalRecorder.hasTrusted(seat, pendingTargetFrame)
          : !recorder.has(seat, pendingTargetFrame)
      ) {
        if (internalRecorder !== null) {
          internalRecorder.recordTrusted(seat, pendingTargetFrame, generation, NEUTRAL_PAD, 'neutral-missing');
        } else {
          recorder.record({
            seat,
            frame: pendingTargetFrame,
            generation,
            pad: NEUTRAL_PAD,
            source: 'neutral-missing',
          });
        }
      }
      // A skipped, unanswered step still counts against the bot, so a stuck
      // bot cannot dodge the limits just because the host advanced past it.
      if (pendingAccepted === null) {
        if (pendingRejectedReason !== null) {
          state.consecutiveInvalid += 1;
        } else {
          state.stats.timeouts += 1;
          state.consecutiveTimeouts += 1;
          recordTimedOutFrame(state, pendingTargetFrame);
        }
      }
      const decision = commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-missing', generation);
      if (state.consecutiveInvalid >= state.maxConsecutiveInvalid) {
        void transitionUnavailable(state, 'disabled', 'invalid-reply-limit');
      } else if (state.consecutiveTimeouts >= state.maxConsecutiveTimeouts) {
        void transitionUnavailable(state, 'disabled', 'timeout-limit');
      }
      return decision;
    }

    if (pendingAccepted !== null) {
      state.consecutiveTimeouts = 0;
      state.consecutiveInvalid = 0;
      state.stats.accepted += 1;
      return commitDecision(seat, targetFrame, pendingAccepted, 'bot', generation);
    }

    if (pendingRejectedReason !== null) {
      state.consecutiveInvalid += 1;
      const decision = commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-invalid', generation);
      if (state.consecutiveInvalid >= state.maxConsecutiveInvalid) {
        void transitionUnavailable(state, 'disabled', 'invalid-reply-limit');
      }
      return decision;
    }

    state.stats.timeouts += 1;
    state.consecutiveTimeouts += 1;
    recordTimedOutFrame(state, targetFrame);
    const decision = commitDecision(seat, targetFrame, NEUTRAL_PAD, 'neutral-timeout', generation);
    if (state.consecutiveTimeouts >= state.maxConsecutiveTimeouts) {
      void transitionUnavailable(state, 'disabled', 'timeout-limit');
    }
    return decision;
  }

  function collectSeat(seat: Slot, state: MutableSeatState, targetFrame: number): FrameDecision {
    // During rollback or replay, reuse the exact recorded pad without touching the bot.
    const existing =
      internalRecorder !== null
        ? internalRecorder.padForTrusted(seat, targetFrame)
        : recorder.padFor(seat, targetFrame);
    if (existing != null) {
      return Object.freeze({ ...existing, replayed: true });
    }
    return collectSeatUnrecorded(seat, state, targetFrame);
  }

  function trackCleanup(result: void | Promise<void>): Promise<void> {
    if (!result) return Promise.resolve();
    const p = Promise.resolve(result).catch(() => undefined);
    pendingCleanups.add(p);
    void p.finally(() => pendingCleanups.delete(p));
    return p;
  }

  function detachEndpoint(state: MutableSeatState, stopReason: string | null): Promise<void> {
    const endpoint = state.endpoint;
    const prevGeneration = state.generation;
    const unsubscribers = state.unsubscribers;
    state.endpoint = null;
    if (endpoint && boundEndpoints.get(endpoint) === state.seat) boundEndpoints.delete(endpoint);
    state.unsubscribers = [];
    state.pending = null;
    state.ready = false;
    state.botName = null;
    state.botMode = null;
    state.playerViewOnly = null;
    state.timedOutFrames.clear();
    notifyWaiters(state);

    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe();
      } catch {
        // Best-effort listener cleanup.
      }
    }
    if (!endpoint) return Promise.resolve();
    if (stopReason !== null && prevGeneration >= 1) {
      try {
        endpoint.postMessage({
          version: PROTOCOL_VERSION,
          kind: 'bot.stop',
          seat: state.seat,
          generation: prevGeneration,
          reason: stopReason,
        });
      } catch {
        // Endpoint may already be closed or crashed.
      }
    }
    try {
      return trackCleanup(endpoint.terminate());
    } catch {
      return Promise.resolve();
    }
  }

  function transitionUnavailable(
    state: MutableSeatState,
    status: 'unassigned' | 'disabled' | 'crashed',
    reason: string | null,
  ): Promise<void> {
    const cleanup = detachEndpoint(state, status === 'crashed' ? null : reason);
    state.generation += 1;
    state.status = status;
    state.disabledReason = status === 'disabled' ? reason : status === 'crashed' ? (reason ?? 'crashed') : null;
    state.consecutiveTimeouts = 0;
    state.consecutiveInvalid = 0;
    notifyWaiters(state);
    return cleanup;
  }

  function recordTimedOutFrame(state: MutableSeatState, frame: number) {
    state.timedOutFrames.add(frame);
    if (state.timedOutFrames.size > MAX_TIMED_OUT_HISTORY) {
      const oldest = state.timedOutFrames.values().next().value;
      if (oldest !== undefined) state.timedOutFrames.delete(oldest);
    }
  }

  function handleBotMessage(
    state: MutableSeatState,
    boundGeneration: number,
    boundEndpoint: BotEndpoint,
    parsed: ParsedBotEnvelope,
  ) {
    // Reject late emissions from detached or superseded endpoints even if an endpoint ignores unsubscribe.
    if (
      closed ||
      state.endpoint !== boundEndpoint ||
      state.generation !== boundGeneration ||
      state.status !== 'active'
    ) {
      state.stats.staleGenerations += 1;
      return;
    }

    if (!parsed.ok) {
      state.stats.malformedMessages += 1;
      if (state.pending && state.pending.accepted === null && state.pending.rejectedReason === null) {
        state.pending.rejectedReason = parsed.reason;
        notifyWaiters(state);
      }
      return;
    }

    if (parsed.seat !== state.seat) {
      state.stats.spoofedSeats += 1;
      if (state.pending && state.pending.accepted === null && state.pending.rejectedReason === null) {
        state.pending.rejectedReason = 'spoofed-seat';
        notifyWaiters(state);
      }
      return;
    }

    if (parsed.generation !== state.generation) {
      state.stats.staleGenerations += 1;
      return;
    }

    if (parsed.kind === 'bot.ready') {
      state.ready = true;
      state.botName = parsed.name;
      state.botMode = parsed.mode;
      state.playerViewOnly = parsed.playerViewOnly;
      return;
    }

    const pending = state.pending;
    if (!pending || parsed.targetFrame !== pending.targetFrame) {
      state.stats.staleFrames += 1;
      if (state.timedOutFrames.has(parsed.targetFrame)) {
        state.stats.lateReplies += 1;
      }
      return;
    }

    if (pending.accepted !== null || pending.rejectedReason !== null || pending.late) {
      state.stats.duplicateReplies += 1;
      return;
    }

    const now = clock();
    if (
      closed ||
      state.endpoint !== boundEndpoint ||
      state.generation !== boundGeneration ||
      state.status !== 'active' ||
      state.pending !== pending
    ) {
      return;
    }
    if (now > pending.deadlineAt) {
      state.stats.lateReplies += 1;
      pending.late = true;
      notifyWaiters(state);
      return;
    }

    const padValidation = validatePadInput(parsed.rawPad, state.controls);
    if (
      closed ||
      state.endpoint !== boundEndpoint ||
      state.generation !== boundGeneration ||
      state.status !== 'active' ||
      state.pending !== pending
    ) {
      return;
    }
    if (!padValidation.ok) {
      state.stats.invalidPads += 1;
      pending.rejectedReason = padValidation.reason;
      notifyWaiters(state);
      return;
    }

    pending.accepted = padValidation.value;
    notifyWaiters(state);
  }

  function handleBotCrash(
    state: MutableSeatState,
    boundGeneration: number,
    boundEndpoint: BotEndpoint,
    reason: string,
  ) {
    if (
      closed ||
      state.endpoint !== boundEndpoint ||
      state.generation !== boundGeneration ||
      state.status !== 'active'
    ) {
      return;
    }
    state.stats.crashes += 1;
    void transitionUnavailable(state, 'crashed', reason);
  }

  return {
    recorder,

    assignSeat(seat: Slot, config: SeatBotConfig) {
      if (closed) throw new Error('Bot controller provider is closed');
      const state = requireSeat(seat);
      const observationSchema = config.observationSchema;
      if (!isValidSchemaName(observationSchema)) {
        throw new RangeError(`Invalid observationSchema: ${String(observationSchema)}`);
      }
      const view = config.view ?? 'player';
      if (!isObservationView(view)) throw new RangeError(`Invalid view: ${String(view)}`);
      const controlsValidation = validateControlLimits(config.controls ?? DEFAULT_CONTROL_LIMITS);
      if (!controlsValidation.ok) throw new RangeError(controlsValidation.reason);
      const deadlineMs = assertDeadline(config.deadlineMs ?? defaultDeadlineMs, 'deadlineMs');
      const maxTimeouts = assertPositiveInt(
        config.maxConsecutiveTimeouts ?? defaultMaxTimeouts,
        'maxConsecutiveTimeouts',
      );
      const maxInvalid = assertPositiveInt(config.maxConsecutiveInvalid ?? defaultMaxInvalid, 'maxConsecutiveInvalid');
      const endpointCandidate: unknown = config.endpoint;
      if (
        typeof endpointCandidate !== 'object' ||
        endpointCandidate === null ||
        typeof (endpointCandidate as BotEndpoint).postMessage !== 'function' ||
        typeof (endpointCandidate as BotEndpoint).onMessage !== 'function' ||
        typeof (endpointCandidate as BotEndpoint).terminate !== 'function'
      ) {
        throw new TypeError('endpoint must implement postMessage, onMessage and terminate');
      }
      const boundEndpoint = endpointCandidate as BotEndpoint;
      const boundSeat = boundEndpoints.get(boundEndpoint);
      if (boundSeat !== undefined) {
        throw new Error(`Bot endpoint is already driving seat ${boundSeat}; give each seat its own endpoint`);
      }

      // Cleanly detach any prior driver before bumping generation.
      void detachEndpoint(state, 'reassigned');

      state.generation += 1;
      const boundGeneration = state.generation;

      state.status = 'active';
      state.endpoint = boundEndpoint;
      boundEndpoints.set(boundEndpoint, seat);
      state.controls = controlsValidation.value;
      state.observationSchema = observationSchema;
      state.view = view;
      state.deadlineMs = deadlineMs;
      state.maxConsecutiveTimeouts = maxTimeouts;
      state.maxConsecutiveInvalid = maxInvalid;
      state.consecutiveTimeouts = 0;
      state.consecutiveInvalid = 0;
      state.disabledReason = null;
      state.pending = null;
      state.ready = false;
      state.botName = null;
      state.botMode = null;
      state.playerViewOnly = null;

      const unsubs: (() => void)[] = [];
      // Bot callbacks never throw back into the endpoint: a fault while handling
      // one seat's message ends that seat, not the delivery loop or the host.
      // Direct zero-rest-arg handlers avoid allocating a rest array on every message.
      const crashOnHostError = () => {
        try {
          handleBotCrash(state, boundGeneration, boundEndpoint, 'host-handler-error');
        } catch {
          // Nothing more to do for this seat.
        }
      };
      // Unsubscribers live on the seat as they are added, so a throwing
      // subscribe still leaves cleanup able to undo the earlier ones.
      state.unsubscribers = unsubs;
      try {
        unsubs.push(
          boundEndpoint.onMessage((message) => {
            try {
              // Skip parsing messages from detached, closed, or superseded endpoints.
              if (
                closed ||
                state.endpoint !== boundEndpoint ||
                state.generation !== boundGeneration ||
                state.status !== 'active'
              ) {
                state.stats.staleGenerations += 1;
                return;
              }
              const pending = state.pending;
              if (pending !== null && pending.accepted === null && pending.rejectedReason === null && !pending.late) {
                let rawPad: unknown = UNMATCHED_BOT_INPUT;
                let readFailed = false;
                if (message === lastTrustedBotReply && message !== null) {
                  const r = message as {
                    readonly seat: Slot;
                    readonly generation: number;
                    readonly targetFrame: number;
                    readonly pad: Readonly<PadInput>;
                  };
                  if (
                    r.seat === state.seat &&
                    r.generation === boundGeneration &&
                    r.targetFrame === pending.targetFrame
                  ) {
                    rawPad = r.pad;
                  }
                } else {
                  try {
                    rawPad = extractMatchingBotInputRawPad(message, state.seat, boundGeneration, pending.targetFrame);
                  } catch {
                    readFailed = true;
                  }
                }
                if (readFailed) {
                  handleBotMessage(state, boundGeneration, boundEndpoint, {
                    ok: false,
                    reason: 'message could not be read',
                  });
                  return;
                }
                if (rawPad !== UNMATCHED_BOT_INPUT) {
                  const now = clock();
                  if (
                    closed ||
                    state.endpoint !== boundEndpoint ||
                    state.generation !== boundGeneration ||
                    state.status !== 'active' ||
                    state.pending !== pending
                  ) {
                    return;
                  }
                  if (now > pending.deadlineAt) {
                    state.stats.lateReplies += 1;
                    pending.late = true;
                    notifyWaiters(state);
                    return;
                  }
                  const fastPad = validatePadDirect(rawPad, state.controls);
                  if (fastPad !== null) {
                    if (
                      closed ||
                      state.endpoint !== boundEndpoint ||
                      state.generation !== boundGeneration ||
                      state.status !== 'active' ||
                      state.pending !== pending
                    ) {
                      return;
                    }
                    pending.accepted = fastPad;
                    notifyWaiters(state);
                    return;
                  }
                  const padValidation = validatePadInput(rawPad, state.controls);
                  if (
                    closed ||
                    state.endpoint !== boundEndpoint ||
                    state.generation !== boundGeneration ||
                    state.status !== 'active' ||
                    state.pending !== pending
                  ) {
                    return;
                  }
                  if (!padValidation.ok) {
                    state.stats.invalidPads += 1;
                    pending.rejectedReason = padValidation.reason;
                    notifyWaiters(state);
                    return;
                  }
                  pending.accepted = padValidation.value;
                  notifyWaiters(state);
                  return;
                }
              }
              let parsed: ParsedBotEnvelope;
              try {
                parsed = parseBotEnvelope(message);
              } catch {
                parsed = { ok: false, reason: 'message could not be read' };
              }
              handleBotMessage(state, boundGeneration, boundEndpoint, parsed);
            } catch {
              crashOnHostError();
            }
          }),
        );
        if (boundEndpoint.onError) {
          unsubs.push(
            boundEndpoint.onError(() => {
              try {
                handleBotCrash(state, boundGeneration, boundEndpoint, 'endpoint-error');
              } catch {
                crashOnHostError();
              }
            }),
          );
        }
        if (boundEndpoint.onClose) {
          unsubs.push(
            boundEndpoint.onClose((code?: number) => {
              try {
                handleBotCrash(
                  state,
                  boundGeneration,
                  boundEndpoint,
                  code === undefined ? 'endpoint-closed' : `exit-${code}`,
                );
              } catch {
                crashOnHostError();
              }
            }),
          );
        }
      } catch {
        handleBotCrash(state, boundGeneration, boundEndpoint, 'subscribe-failed');
        return { seat, generation: boundGeneration };
      }

      try {
        boundEndpoint.postMessage({
          version: PROTOCOL_VERSION,
          kind: 'bot.init',
          seat,
          generation: boundGeneration,
          controls: state.controls,
          observationSchema,
          view,
        });
      } catch {
        handleBotCrash(state, boundGeneration, boundEndpoint, 'init-post-failed');
      }

      return { seat, generation: boundGeneration };
    },

    releaseSeat(seat: Slot, reason = 'released'): Promise<void> {
      const state = requireSeat(seat);
      if (state.status === 'unassigned' && !state.endpoint) return Promise.resolve();
      return transitionUnavailable(state, 'unassigned', reason);
    },

    disableSeat(seat: Slot, reason: string): Promise<void> {
      const state = requireSeat(seat);
      return transitionUnavailable(state, 'disabled', reason);
    },

    dispatch(seat: Slot, request: DispatchRequest): DispatchResult {
      const state = requireSeat(seat);
      if (closed) return { ok: false, seat, reason: 'closed' };
      if (state.status !== 'active') {
        return { ok: false, seat, reason: state.status };
      }
      const sourceFrame = request.sourceFrame;
      const targetFrame = request.targetFrame;
      const validFrames =
        typeof sourceFrame === 'number' &&
        typeof targetFrame === 'number' &&
        ((sourceFrame | 0) === sourceFrame ? sourceFrame >= 0 : isFrameIndex(sourceFrame)) &&
        ((targetFrame | 0) === targetFrame ? targetFrame >= 0 : isFrameIndex(targetFrame)) &&
        targetFrame >= sourceFrame;
      if (!validFrames) {
        return { ok: false, seat, reason: 'invalid-frame' };
      }

      const deadlineMs = request.deadlineMs ?? state.deadlineMs;
      if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs < 0) {
        return { ok: false, seat, reason: 'invalid-deadline' };
      }

      if (
        internalRecorder !== null
          ? internalRecorder.hasTrusted(seat, targetFrame)
          : recorder.has(seat, targetFrame)
      ) {
        return { ok: false, seat, reason: 'already-recorded' };
      }

      if (state.pending !== null) {
        return { ok: false, seat, reason: 'pending-exists' };
      }

      const boundGeneration = state.generation;
      const endpoint = state.endpoint;
      if (!endpoint) return { ok: false, seat, reason: 'unassigned' };

      const rawObservation = request.observation;
      const expectedSchema = state.observationSchema;
      const expectedView = state.view;
      let obs =
        expectedSchema !== null
          ? validateObservationDirect(rawObservation, expectedSchema, expectedView, bounds)
          : null;
      if (obs === null) {
        const validated = validateObservation(rawObservation, bounds);
        if (!validated.ok) {
          return { ok: false, seat, reason: 'invalid-observation', detail: validated.reason };
        }
        if (validated.value.schema !== expectedSchema) {
          return { ok: false, seat, reason: 'schema-mismatch' };
        }
        if (validated.value.view !== expectedView) {
          return { ok: false, seat, reason: 'view-mismatch' };
        }
        obs = validated.value;
      }

      // Re-verify seat binding, status, pending slot, and recording state after observation
      // validation (which may have triggered synchronous reentrant callbacks via custom inputs).
      if (closed) return { ok: false, seat, reason: 'closed' };
      if (state.status !== 'active') return { ok: false, seat, reason: state.status };
      if (state.endpoint !== endpoint || state.generation !== boundGeneration) {
        return { ok: false, seat, reason: 'unassigned' };
      }
      if (
        internalRecorder !== null
          ? internalRecorder.hasTrusted(seat, targetFrame)
          : recorder.has(seat, targetFrame)
      ) {
        return { ok: false, seat, reason: 'already-recorded' };
      }
      if (state.pending !== null) {
        return { ok: false, seat, reason: 'pending-exists' };
      }

      const sentAt = clock();
      if (closed) return { ok: false, seat, reason: 'closed' };
      if (state.status !== 'active') return { ok: false, seat, reason: state.status };
      if (state.endpoint !== endpoint || state.generation !== boundGeneration) {
        return { ok: false, seat, reason: 'unassigned' };
      }
      if (
        internalRecorder !== null
          ? internalRecorder.hasTrusted(seat, targetFrame)
          : recorder.has(seat, targetFrame)
      ) {
        return { ok: false, seat, reason: 'already-recorded' };
      }
      if (state.pending !== null) {
        return { ok: false, seat, reason: 'pending-exists' };
      }
      const deadlineAt = sentAt + deadlineMs;
      // Allocate a fresh pending decision object per dispatch so a reentrant or
      // superseded callback holding a prior PendingDecision reference can never
      // mutate a later dispatch's decision (LLP 0010 D1).
      state.pending = {
        sourceFrame,
        targetFrame,
        sentAt,
        deadlineAt,
        accepted: null,
        rejectedReason: null,
        late: false,
      };
      state.stats.dispatched += 1;

      try {
        endpoint.postMessage({
          version: PROTOCOL_VERSION,
          kind: 'bot.step',
          seat,
          generation: boundGeneration,
          sourceFrame,
          targetFrame,
          deadlineMs,
          controls: state.controls,
          observation: obs,
        });
      } catch {
        handleBotCrash(state, boundGeneration, endpoint, 'step-post-failed');
        return { ok: false, seat, reason: 'post-failed' };
      }
      // An in-process bot can crash, close, or be reassigned while handling the step.
      // Re-read: the post may have run bot code that changed this seat.
      const statusAfterPost = readStatus(state);
      if (state.generation !== boundGeneration || statusAfterPost !== 'active') {
        return { ok: false, seat, reason: statusAfterPost === 'disabled' ? 'disabled' : 'crashed' };
      }

      return {
        ok: true,
        seat,
        generation: boundGeneration,
        targetFrame,
        deadlineAt,
      };
    },

    collect(seat: Slot, targetFrame: number): FrameDecision {
      const state = requireSeat(seat);
      if (
        typeof targetFrame !== 'number' ||
        !((targetFrame | 0) === targetFrame ? targetFrame >= 0 : isFrameIndex(targetFrame))
      ) {
        throw new RangeError(`Invalid targetFrame: ${String(targetFrame)}`);
      }
      return collectSeat(seat, state, targetFrame);
    },

    collectFrame(targetFrame: number, targetSeats?: readonly Slot[]): CollectedFrame {
      if (targetSeats === undefined && internalRecorder !== null) {
        const validFrame =
          typeof targetFrame === 'number' &&
          ((targetFrame | 0) === targetFrame ? targetFrame >= 0 : isFrameIndex(targetFrame));
        if (validFrame) {
          const s0 = seats[0];
          const s1 = seats[1];
          const s2 = seats[2];
          const s3 = seats[3];
          const p0 = s0.pending;
          const p1 = s1.pending;
          const p2 = s2.pending;
          const p3 = s3.pending;
          // Only take the unrolled 4-seat fast path when every seat already has an
          // accepted decision for targetFrame, so no bot.stop / transitionUnavailable
          // callback can execute synchronously mid-loop and mutate another seat.
          if (
            s0.status === 'active' &&
            s1.status === 'active' &&
            s2.status === 'active' &&
            s3.status === 'active' &&
            p0 !== null &&
            p0.targetFrame === targetFrame &&
            p0.accepted !== null &&
            p1 !== null &&
            p1.targetFrame === targetFrame &&
            p1.accepted !== null &&
            p2 !== null &&
            p2.targetFrame === targetFrame &&
            p2.accepted !== null &&
            p3 !== null &&
            p3.targetFrame === targetFrame &&
            p3.accepted !== null &&
            !internalRecorder.hasTrusted(0, targetFrame) &&
            !internalRecorder.hasTrusted(1, targetFrame) &&
            !internalRecorder.hasTrusted(2, targetFrame) &&
            !internalRecorder.hasTrusted(3, targetFrame)
          ) {
            const d0 = collectSeatUnrecorded(0, s0, targetFrame);
            const d1 = collectSeatUnrecorded(1, s1, targetFrame);
            const d2 = collectSeatUnrecorded(2, s2, targetFrame);
            const d3 = collectSeatUnrecorded(3, s3, targetFrame);
            return Object.freeze({
              frame: targetFrame,
              pads: { 0: d0.pad, 1: d1.pad, 2: d2.pad, 3: d3.pad },
              decisions: Object.freeze([d0, d1, d2, d3]),
            });
          }
        }
      }
      const pads: Partial<Record<Slot, Readonly<PadInput>>> = {};
      const decisions: FrameDecision[] = [];
      if (targetSeats) {
        if (targetSeats.length > 0 && !isFrameIndex(targetFrame)) {
          throw new RangeError(`Invalid targetFrame: ${String(targetFrame)}`);
        }
        for (let i = 0; i < targetSeats.length; i++) {
          const seat = targetSeats[i]!;
          const state = requireSeat(seat);
          const decision = collectSeat(seat, state, targetFrame);
          pads[seat] = decision.pad;
          decisions.push(decision);
        }
      } else {
        const validFrame = isFrameIndex(targetFrame);
        for (let i = 0; i < 4; i++) {
          const seat = i as Slot;
          const state = seats[seat];
          const existing = validFrame
            ? internalRecorder !== null
              ? internalRecorder.padForTrusted(seat, targetFrame)
              : recorder.padFor(seat, targetFrame)
            : null;
          if (existing != null) {
            const decision = Object.freeze({ ...existing, replayed: true });
            pads[seat] = decision.pad;
            decisions.push(decision);
            continue;
          }
          if (state.status === 'unassigned') continue;
          if (!validFrame) throw new RangeError(`Invalid targetFrame: ${String(targetFrame)}`);
          const decision = collectSeatUnrecorded(seat, state, targetFrame);
          pads[seat] = decision.pad;
          decisions.push(decision);
        }
      }
      return Object.freeze({ frame: targetFrame, pads, decisions: Object.freeze(decisions) });
    },

    waitForFrame(targetFrame: number, targetSeats?: readonly Slot[]): Promise<void> {
      const list = targetSeats ?? ALL_SEATS;
      let tracked: MutableSeatState[] | null = null;
      let maxDeadline = -Infinity;
      for (let i = 0; i < list.length; i++) {
        const state = requireSeat(list[i]!);
        const p = state.pending;
        if (p !== null && p.targetFrame === targetFrame) {
          if (!closed && state.status === 'active' && p.accepted === null && p.rejectedReason === null && !p.late) {
            if (p.deadlineAt > maxDeadline) maxDeadline = p.deadlineAt;
            if (tracked === null) tracked = [state];
            else tracked.push(state);
          }
        }
      }
      if (tracked === null || maxDeadline <= clock()) return Promise.resolve();

      const pendingStates = tracked;
      const isSettled = (state: MutableSeatState): boolean => {
        if (closed || state.status !== 'active') return true;
        const p = state.pending;
        if (!p || p.targetFrame !== targetFrame) return true;
        return p.accepted !== null || p.rejectedReason !== null || p.late;
      };

      const remainingWaitMs = (): number => {
        let latest = -Infinity;
        for (let i = 0; i < pendingStates.length; i++) {
          const state = pendingStates[i]!;
          if (!isSettled(state) && state.pending) {
            if (state.pending.deadlineAt > latest) latest = state.pending.deadlineAt;
          }
        }
        if (latest === -Infinity) return 0;
        return Math.max(0, latest - clock());
      };

      return new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;
        let done = false;

        const finish = () => {
          if (done) return;
          done = true;
          if (timer !== null) {
            clearTimeout(timer);
            activeTimers.delete(timer);
            timer = null;
          }
          for (let i = 0; i < pendingStates.length; i++) {
            const st = pendingStates[i]!;
            const w = st.waiters;
            if (w !== null) {
              w.delete(check);
              if (w.size === 0) st.waiters = null;
            }
          }
          resolve();
        };

        const check = () => {
          if (pendingStates.every(isSettled) || remainingWaitMs() === 0) finish();
        };

        for (let i = 0; i < pendingStates.length; i++) {
          const st = pendingStates[i]!;
          if (st.waiters === null) st.waiters = new Set();
          st.waiters.add(check);
        }
        const waitMs = Math.ceil(remainingWaitMs());
        timer = setTimeout(finish, waitMs);
        activeTimers.add(timer);
      });
    },

    recordedPad(seat: Slot, frame: number): RecordedInput | null {
      requireSeat(seat);
      return recorder.padFor(seat, frame);
    },

    seatInfo(seat: Slot): SeatSnapshot {
      const state = requireSeat(seat);
      return Object.freeze({
        seat: state.seat,
        status: state.status,
        generation: state.generation,
        ready: state.ready,
        botName: state.botName,
        botMode: state.botMode,
        playerViewOnly: state.playerViewOnly,
        hasPending: state.pending !== null,
        pendingFrame: state.pending?.targetFrame ?? null,
        consecutiveTimeouts: state.consecutiveTimeouts,
        consecutiveInvalid: state.consecutiveInvalid,
        disabledReason: state.disabledReason,
        stats: Object.freeze({ ...state.stats }),
      });
    },

    exportTape(): BotInputTape {
      return recorder.exportTape();
    },

    async close(): Promise<void> {
      if (closed) {
        await Promise.allSettled(pendingCleanups);
        return;
      }
      closed = true;
      for (const timer of activeTimers) {
        clearTimeout(timer);
        activeTimers.delete(timer);
      }
      const stops: Promise<void>[] = [];
      for (const seat of ALL_SEATS) {
        const state = seats[seat];
        stops.push(detachEndpoint(state, 'provider-closed'));
        state.generation += 1;
        state.status = 'unassigned';
        notifyWaiters(state);
      }
      await Promise.allSettled([...stops, ...pendingCleanups]);
    },
  };
}
