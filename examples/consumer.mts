import { peerLeadBudget, seatState } from '@longcouch/sdk/netplay';
import { NEUTRAL_PAD } from '@longcouch/sdk/bots';
import { type GameReader, confirmedReader } from '@longcouch/sdk/events';
import { createMomentPlugins, type MomentPlugin } from '@longcouch/sdk/plugins';
import { decideLanePilotPad, DEFAULT_CONTROL_LIMITS, LANE_PILOT_SCHEMA } from '@longcouch/sdk/bots';
import { createGroupCall, type GroupOptions } from '@longcouch/sdk/calls';

export function attachCall(options: GroupOptions) {
  return createGroupCall(options);
}
export function watch(reader: GameReader, plugin: MomentPlugin) {
  const bus = createMomentPlugins({ matchId: 'sample', game: reader.game });
  bus.register(plugin);
  return confirmedReader(reader, event => bus.receive(event));
}
export const pads = {
  0: NEUTRAL_PAD,
  1: decideLanePilotPad({ schema: LANE_PILOT_SCHEMA, view: 'player', fields: {} }, DEFAULT_CONTROL_LIMITS),
};
export const lead = peerLeadBudget(seatState(2));
