import { peerLeadBudget, seatState } from '@longcouch/sdk/netplay';
import { NEUTRAL_PAD } from '@longcouch/sdk/bots';
import { type GameReader, confirmedReader } from '@longcouch/sdk/events';
import {
  createCasualAchievementsPlugin,
  createExtensionCatalog,
  createMomentHapticsPlugin,
  createMomentPlugins,
  validateModPack,
  type MomentPlugin,
} from '@longcouch/sdk/plugins';
import { createGamepadHaptics, createRumblePakBridge } from '@longcouch/sdk/haptics';
import { decideLanePilotPad, DEFAULT_CONTROL_LIMITS, LANE_PILOT_SCHEMA } from '@longcouch/sdk/bots';
import { createGroupCall, type GroupOptions } from '@longcouch/sdk/calls';

export function attachCall(options: GroupOptions) {
  return createGroupCall(options);
}
export function watch(reader: GameReader, plugin: MomentPlugin) {
  const haptics = createGamepadHaptics();
  const bus = createMomentPlugins({
    matchId: 'sample',
    game: reader.game,
    onHaptic: req => haptics.handleRequest(req),
  });
  bus.register(plugin);
  bus.register(createMomentHapticsPlugin());
  bus.register(createCasualAchievementsPlugin());
  return {
    reader: confirmedReader(reader, event => bus.receive(event)),
    rumble: createRumblePakBridge({ haptics }),
  };
}
export const sampleCatalog = createExtensionCatalog([
  {
    meta: {
      id: 'sample-unlock',
      name: 'Sample Unlock',
      summary: 'Unlocks sample tracks at boot.',
      type: 'mod-pack',
      scope: { kind: 'all' },
      defaultEnabled: true,
    },
    modPack: validateModPack({
      meta: {
        id: 'sample-unlock',
        name: 'Sample Unlock',
        summary: 'Unlocks sample tracks at boot.',
        type: 'mod-pack',
        scope: { kind: 'all' },
        defaultEnabled: true,
      },
      category: 'unlock',
      applyAt: 'boot',
      patches: [{ address: 0x0010, width: 1, value: 1 }],
    }),
  },
]);
export const pads = {
  0: NEUTRAL_PAD,
  1: decideLanePilotPad({ schema: LANE_PILOT_SCHEMA, view: 'player', fields: {} }, DEFAULT_CONTROL_LIMITS),
};
export const lead = peerLeadBudget(seatState(2));
