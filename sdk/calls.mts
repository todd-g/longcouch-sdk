import { createCall as pair } from './play/call.mjs';
import { createGroupCall as group } from './play/group-call.mjs';

export type Seat = 1 | 2 | 3 | 4;

export interface CallState {
  phase: string;
  message: string;
  joined: boolean;
  muted: boolean;
  invited: boolean;
  needsPlay: boolean;
}

export interface Signal {
  kind: 'invite' | 'ready' | 'leave' | 'description' | 'quality' | 'drop';
  id: number;
  to?: number;
  sdp?: string;
  tier?: number;
}

interface CommonOptions {
  localVideo: HTMLVideoElement;
  onState(state: CallState): void;
  videoFloor?: number;
  iceServers?: RTCIceServer[];
  nameOf?: (seat: Seat) => string | null;
}
export interface PairOptions extends CommonOptions {
  guest: boolean;
  remoteVideo: HTMLVideoElement;
  send(signal: Signal): boolean | void;
}
export interface GroupOptions extends CommonOptions {
  seat: Seat;
  remoteVideos: ReadonlyMap<Seat, HTMLVideoElement>;
  send(to: Seat, signal: Signal): boolean | void;
}

export const createCall: (options: PairOptions) => ReturnType<typeof pair> = pair as (options: PairOptions) => ReturnType<typeof pair>;
export const createGroupCall: (options: GroupOptions) => ReturnType<typeof group> = group as (options: GroupOptions) => ReturnType<typeof group>;
