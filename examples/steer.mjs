import { NEUTRAL_PAD, PROTOCOL_VERSION, createMemoryEndpoint } from '@longcouch/sdk/bots';

export const schema = 'race.offset.v1';
export function steer({ lateralOffset }, controls) {
  if (!Number.isFinite(lateralOffset)) return NEUTRAL_PAD;
  const lx = Math.max(controls.stickMin, Math.min(controls.stickMax, Math.round(-80 * lateralOffset)));
  return { ...NEUTRAL_PAD, buttons: controls.buttonMask & 1, lx: lx || 0 };
}

// A trusted, synchronous endpoint for development. The host controls assignment.
export function makeSteeringBot(decide = steer) {
  return createMemoryEndpoint((message, ctx) => {
    if (message.kind !== 'bot.step') return;
    const { seat, generation, targetFrame, observation, controls } = message;
    if (observation.schema !== schema || observation.view !== 'player') return;
    const pad = decide(observation.fields, controls);
    if (!pad) return;
    ctx.reply({ version: PROTOCOL_VERSION, kind: 'bot.input', seat, generation, targetFrame, pad });
  }).endpoint;
}
