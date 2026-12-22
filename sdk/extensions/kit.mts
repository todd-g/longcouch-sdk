import type { MomentDraft } from '../results/types.ts';
import type { ConfirmedEvent } from '../room/confirmed.mts';
import {
  createMomentPlugins,
  type MomentDelivery,
  type MomentPlugin,
  type MomentPluginHostOptions,
} from './moments.mts';

export interface Tape {
  readonly header: {
    readonly version: 1;
    readonly game: string;
    readonly players: number;
    readonly labels: readonly string[];
    readonly recorded: string;
  };
  readonly messages: readonly (Omit<ConfirmedEvent, 'event'> & { event: MomentDraft })[];
}

// What a plugin can ask the host for. onLive and onRetire tell the host about the bus itself; they are not requests.
type Callback = Exclude<Extract<keyof MomentPluginHostOptions, `on${string}`>, 'onLive' | 'onRetire'>;
export type Request = {
  [K in Callback]: {
    type: K extends `on${infer Name}` ? Uncapitalize<Name> : never;
    request: Parameters<NonNullable<MomentPluginHostOptions[K]>>[0];
  };
}[Callback];

type Example = {
  game: string;
  labels?: readonly string[];
  messages: readonly ConfirmedEvent[];
};

/** Run a fresh plugin on the room bus. A number delivers that many initial messages as history. */
export function playPlugin(plugin: MomentPlugin, input: Tape | Example, delivery: MomentDelivery | number = 'live') {
  const { game, labels } = 'header' in input ? input.header : input;
  const requests: Request[] = [];
  // Add one line here for each new host request.
  // @ref LLP 0002#d3 — a request the kit can't see can't be tested
  const collect = {
    onBanner: (request) => requests.push({ type: 'banner', request }),
    onClipMark: (request) => requests.push({ type: 'clipMark', request }),
    onSound: (request) => requests.push({ type: 'sound', request }),
    onHaptic: (request) => requests.push({ type: 'haptic', request }),
    onCard: (request) => requests.push({ type: 'card', request }),
    onPictures: (request) => requests.push({ type: 'pictures', request }),
  } satisfies Required<Pick<MomentPluginHostOptions, Callback>>;
  const bus = createMomentPlugins({
    game,
    matchId: 'test-' + game,
    actorLabel: (port) => (labels ? (labels[port] ?? null) : 'Player ' + (port + 1)),
    ...collect,
  });
  bus.register(plugin);
  // What it asked for on joining (its pictures), before any moment: these stand for as long as it is on.
  const standing = requests.splice(0);
  const micros: number[] = [];
  const requestCounts: number[] = [];
  try {
    for (const [index, message] of input.messages.entries()) {
      const mode = typeof delivery === 'number' ? (index < delivery ? 'history' : 'live') : delivery;
      const start = performance.now();
      bus.receive(message, mode);
      micros.push((performance.now() - start) * 1000);
      requestCounts.push(requests.length);
    }
    return { requests, standing, stats: bus.stats(), micros, requestCounts };
  } finally {
    bus.close();
  }
}
