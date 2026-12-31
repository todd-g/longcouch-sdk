// Only wrap already-constructed local workers or memory endpoints. Workers
// isolate scheduling, not permissions. Replies stay unknown until decoded.
// A structural type keeps browser consumers independent of Node declarations.
interface NodeWorker {
  readonly threadId: number;
  postMessage(message: HostToBotMessage): void;
  on(event: 'exit', listener: (code: number) => void): unknown;
  on(event: 'message' | 'messageerror' | 'error', listener: (value: unknown) => void): unknown;
  off(event: 'exit', listener: (code: number) => void): unknown;
  off(event: 'message' | 'messageerror', listener: (value: unknown) => void): unknown;
  terminate(): Promise<number>;
}
import type { BotEndpoint, BotMessageListener, HostToBotMessage } from './protocol.mts';
import { CAN_FAST_INSPECT, isProxyFn } from './inspect-internal.mts';

const CLONE_BAIL = Symbol('clone-bail');
const cloneSeen: (object | undefined)[] = Array.from({ length: 8 });
let cloneSeenN = 0;
let fastCloning = false;

function clonePlainFast(v: unknown, depth: number): unknown {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t !== 'object') return t === 'function' || t === 'symbol' ? CLONE_BAIL : v;
  const obj = v as object;
  if (depth > 4 || isProxyFn!(obj) || Array.isArray(obj) || Object.getPrototypeOf(obj) !== Object.prototype) {
    return CLONE_BAIL;
  }
  for (let i = 0; i < cloneSeenN; i++) if (cloneSeen[i] === obj) return CLONE_BAIL;
  if (cloneSeenN >= 8 || Object.getOwnPropertySymbols(obj).length !== 0) return CLONE_BAIL;
  cloneSeen[cloneSeenN++] = obj;
  const keys = Object.keys(obj);
  let hasNested = false;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    if (k === '__proto__') return CLONE_BAIL;
    const d = Object.getOwnPropertyDescriptor(obj, k);
    if (!d || !Object.hasOwn(d, 'value')) return CLONE_BAIL;
    const fv = d.value;
    if (fv !== null && typeof fv === 'object') hasNested = true;
    else if (typeof fv === 'function' || typeof fv === 'symbol') return CLONE_BAIL;
  }
  const out = { ...(obj as Record<string, unknown>) };
  if (hasNested) {
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      const fv = out[k];
      if (fv !== null && typeof fv === 'object') {
        const c = clonePlainFast(fv, depth + 1);
        if (c === CLONE_BAIL) return CLONE_BAIL;
        out[k] = c;
      }
    }
  }
  return out;
}

function fastCloneMessage<T>(value: T): T {
  if (!CAN_FAST_INSPECT || fastCloning) return structuredClone(value);
  fastCloning = true;
  cloneSeenN = 0;
  let res: unknown = CLONE_BAIL;
  try {
    res = clonePlainFast(value, 0);
  } catch {
    res = CLONE_BAIL;
  } finally {
    for (let i = 0; i < cloneSeenN; i++) cloneSeen[i] = undefined;
    cloneSeenN = 0;
    fastCloning = false;
  }
  return res === CLONE_BAIL ? structuredClone(value) : (res as T);
}

function listeners<T>() {
  const handlers = new Set<(value: T) => void>();
  let single: ((value: T) => void) | null = null;
  // Cached immutable snapshot for multi-listener delivery; invalidated on mutation
  // without mutating any array currently being iterated.
  let snapshot: ((value: T) => void)[] | null = null;
  let closed = false;
  return {
    subscribe(handler: (value: T) => void) {
      if (closed) return () => {};
      const prevSize = handlers.size;
      handlers.add(handler);
      if (handlers.size !== prevSize) {
        snapshot = null;
        single = handlers.size === 1 ? handler : null;
      }
      return () => {
        if (!handlers.delete(handler)) return;
        snapshot = null;
        single = handlers.size === 1 ? (handlers.values().next().value ?? null) : null;
      };
    },
    emit(value: T) {
      const size = handlers.size;
      if (size === 0) return;
      if (size === 1 && single !== null) {
        // Snapshot semantics for a single listener: only the listener present
        // at delivery start runs, with zero array allocation.
        const fn = single;
        fn(value);
        return;
      }
      // A handler can unsubscribe itself or add a listener. Only listeners
      // present at the start of this delivery should see the current message.
      // A throwing handler must not starve the others; rethrow the first fault
      // only after everyone has seen the message.
      let list = snapshot;
      if (list === null) {
        list = Array.from(handlers);
        snapshot = list;
      }
      let failed = false;
      let fault: unknown;
      for (let i = 0; i < list.length; i++) {
        try {
          const fn = list[i]!;
          fn(value);
        } catch (error) {
          if (!failed) {
            failed = true;
            fault = error;
          }
        }
      }
      if (failed) throw fault;
    },
    close() {
      closed = true;
      single = null;
      snapshot = null;
      handlers.clear();
    },
    get size() {
      return handlers.size;
    },
  };
}

export function createNodeWorkerEndpoint(worker: NodeWorker): BotEndpoint {
  const messages = listeners<unknown>();
  const errors = listeners<unknown>();
  const exits = listeners<number | undefined>();
  let stopping: Promise<void> | null = null;
  worker.on('message', messages.emit);
  worker.on('messageerror', errors.emit);
  worker.on('error', errors.emit);
  worker.on('exit', exits.emit);
  return {
    postMessage(message) {
      if (stopping) throw new Error('Bot endpoint is terminated');
      // threadId is -1 once the thread is gone, possibly before 'exit' fires;
      // posting then would drop silently and the seat would only time out.
      if (worker.threadId < 0) throw new Error('Bot worker has exited');
      worker.postMessage(message);
    },
    onMessage: messages.subscribe,
    onError: errors.subscribe,
    onClose: exits.subscribe,
    terminate() {
      if (stopping) return stopping;
      messages.close();
      errors.close();
      exits.close();
      worker.off('message', messages.emit);
      worker.off('messageerror', errors.emit);
      // Keep a (now empty) 'error' listener: an EventEmitter 'error' with no
      // listener would throw an uncaught exception in the host.
      worker.off('exit', exits.emit);
      stopping = worker.terminate().then(() => undefined);
      return stopping;
    },
  };
}

export interface WebWorkerLike {
  postMessage(message: HostToBotMessage): void;
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  terminate?(): void;
  close?(): void;
  start?(): void;
}

export function createWebWorkerEndpoint(target: WebWorkerLike): BotEndpoint {
  const messages = listeners<unknown>();
  const errors = listeners<unknown>();
  let terminated = false;
  const receive: EventListener = (event) => {
    const data = (event as { data?: unknown }).data;
    messages.emit(data !== undefined || 'data' in event ? data : event);
  };
  const onError: EventListener = (event) => {
    // The controller can detach itself synchronously on a crash. Only
    // cancel the browser's duplicate report after successful delivery.
    const observed = errors.size > 0;
    errors.emit(event);
    if (observed) event.preventDefault();
  };
  target.addEventListener('message', receive);
  target.addEventListener('messageerror', errors.emit);
  target.addEventListener('error', onError);
  target.start?.();
  return {
    postMessage(message) {
      if (terminated) throw new Error('Bot endpoint is terminated');
      target.postMessage(message);
    },
    onMessage: messages.subscribe,
    onError: errors.subscribe,
    terminate() {
      if (terminated) return;
      terminated = true;
      messages.close();
      errors.close();
      target.removeEventListener('message', receive);
      target.removeEventListener('messageerror', errors.emit);
      target.removeEventListener('error', onError);
      target.terminate?.();
      target.close?.();
    },
  };
}

export interface MemoryEndpointContext {
  readonly reply: BotMessageListener;
  readonly fail: (cause: unknown) => void;
  readonly close: (code?: number) => void;
}

export interface MemoryEndpointHandle {
  readonly endpoint: BotEndpoint;
  readonly received: HostToBotMessage[];
  readonly isTerminated: () => boolean;
  readonly listenerCount: () => number;
  readonly emitMessage: BotMessageListener;
  readonly emitError: (cause: unknown) => void;
  readonly emitClose: (code?: number) => void;
}

// Clone both directions by default so a test bot cannot mutate the host's copy.
export function createMemoryEndpoint(
  onHostMessage?: (message: HostToBotMessage, ctx: MemoryEndpointContext) => void,
  options?: { readonly clone?: boolean; readonly onTerminate?: () => void | Promise<void> },
): MemoryEndpointHandle {
  const clone = options?.clone ?? true;
  const messages = listeners<unknown>();
  const errors = listeners<unknown>();
  const exits = listeners<number | undefined>();
  const received: HostToBotMessage[] = [];
  let terminated = false;
  const ctx: MemoryEndpointContext = {
    reply(message) {
      if (!terminated) messages.emit(clone ? fastCloneMessage(message) : message);
    },
    fail: errors.emit,
    close: (code) => exits.emit(code),
  };
  const endpoint: BotEndpoint = {
    postMessage(message) {
      if (terminated) throw new Error('Bot endpoint is terminated');
      const delivered = clone ? fastCloneMessage(message) : message;
      received.push(delivered);
      onHostMessage?.(delivered, ctx);
    },
    onMessage: messages.subscribe,
    onError: errors.subscribe,
    onClose: exits.subscribe,
    terminate() {
      if (terminated) return;
      terminated = true;
      messages.close();
      errors.close();
      exits.close();
      return options?.onTerminate?.();
    },
  };

  return {
    endpoint,
    received,
    isTerminated: () => terminated,
    listenerCount: () => messages.size + errors.size + exits.size,
    emitMessage: ctx.reply,
    emitError: ctx.fail,
    emitClose: ctx.close,
  };
}
