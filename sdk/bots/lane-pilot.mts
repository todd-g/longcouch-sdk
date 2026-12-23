// Shared by the trusted local Node and browser examples. No platform APIs.
import {
  NEUTRAL_PAD,
  PROTOCOL_VERSION,
  type BotObservation,
  type BotStepReply,
  type BotToHostMessage,
  type ControlLimits,
  type HostToBotMessage,
  type PadInput,
  type Slot,
} from './protocol.mts';

export const LANE_PILOT_SCHEMA = 'track.player-view.v1';

export const LANE_PILOT_BUTTONS = Object.freeze({
  GAS: 1 << 0,
  BRAKE: 1 << 1,
  DRIFT: 1 << 11, // N64 R button.
});

function readFiniteNumber(fields: BotObservation['fields'], key: string, fallback = 0): number {
  const value = fields[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Pure deterministic PD steering + curve speed controller using only plain
 * player-view track observations:
 * - lateralOffset: [-1, 1] distance from centerline (+ right, - left)
 * - headingError:  [-1, 1] yaw error relative to track tangent (+ right, - left)
 * - upcomingCurve: [-1, 1] curvature ahead (+ right turn, - left turn)
 * - speedRatio:    [0, 1] current speed / max speed
 * - obstacleSide:  [-1, 1] optional obstacle hint (0 = clear, + = right, - = left)
 * - offTrack:      boolean whether the kart left the road surface
 */
export function decideLanePilotPad(observation: BotObservation, controls: ControlLimits): Readonly<PadInput> {
  if (observation.schema !== LANE_PILOT_SCHEMA || observation.view !== 'player') {
    return NEUTRAL_PAD;
  }

  const fields = observation.fields;
  const lateralOffset = readFiniteNumber(fields, 'lateralOffset', 0);
  const headingError = readFiniteNumber(fields, 'headingError', 0);
  const upcomingCurve = readFiniteNumber(fields, 'upcomingCurve', 0);
  const speedRatio = readFiniteNumber(fields, 'speedRatio', 0);
  const obstacleSide = readFiniteNumber(fields, 'obstacleSide', 0);
  const offTrack = fields.offTrack === true;

  // Target lateral position shifts slightly away from an obstacle ahead.
  const targetOffset = obstacleSide === 0 ? 0 : obstacleSide > 0 ? -0.45 : 0.45;
  const offsetError = targetOffset - lateralOffset;

  // Normalized steering command in [-1, 1]: proportional centering + heading damping + curve feed-forward.
  const rawSteer = offsetError * 1.15 - headingError * 0.75 + upcomingCurve * 0.65;
  const normalizedSteer = Math.max(-1, Math.min(1, rawSteer));

  const steerSpan = normalizedSteer >= 0 ? controls.stickMax : -controls.stickMin;
  const lx = clampInt(normalizedSteer * steerSpan, controls.stickMin, controls.stickMax);

  const sharpCurve = Math.abs(upcomingCurve) > 0.55;
  const shouldBrake = sharpCurve && speedRatio > 0.78;
  const shouldDrift = sharpCurve && !offTrack && speedRatio > 0.5 && Math.abs(normalizedSteer) > 0.45;
  const shouldGas = !shouldBrake && (!offTrack || speedRatio < 0.45);

  let buttons = 0;
  if (shouldGas) buttons |= LANE_PILOT_BUTTONS.GAS;
  if (shouldBrake) buttons |= LANE_PILOT_BUTTONS.BRAKE;
  if (shouldDrift) buttons |= LANE_PILOT_BUTTONS.DRIFT;
  buttons = (buttons & controls.buttonMask) >>> 0;

  if (buttons === 0 && lx === 0) return NEUTRAL_PAD;
  return Object.freeze({
    buttons,
    lx,
    ly: 0,
    cx: 0,
    cy: 0,
  });
}

export function createLanePilotHandler(send: (message: BotToHostMessage) => void, stop: () => void) {
  let assignedSeat: Slot | null = null;
  let assignedGeneration = 0;
  return (msg: HostToBotMessage) => {
    if (typeof msg !== 'object' || msg === null || msg.version !== PROTOCOL_VERSION) return;

    if (msg.kind === 'bot.init') {
      assignedSeat = msg.seat ?? null;
      assignedGeneration = msg.generation ?? 0;
      if (assignedSeat !== null && assignedGeneration >= 1) {
        send({
          version: PROTOCOL_VERSION,
          kind: 'bot.ready',
          seat: assignedSeat,
          generation: assignedGeneration,
          name: 'lane-pilot',
          mode: 'deterministic',
          playerViewOnly: true,
        });
      }
      return;
    }

    if (msg.kind === 'bot.stop') {
      if (msg.seat === assignedSeat && msg.generation === assignedGeneration) {
        assignedSeat = null;
        stop();
      }
      return;
    }

    if (msg.kind === 'bot.step') {
      if (msg.seat !== assignedSeat || msg.generation !== assignedGeneration) return;
      if (!msg.observation || !msg.controls || typeof msg.targetFrame !== 'number') return;
      const pad = decideLanePilotPad(msg.observation, msg.controls);
      const reply: BotStepReply = {
        version: PROTOCOL_VERSION,
        kind: 'bot.input',
        seat: msg.seat,
        generation: msg.generation,
        targetFrame: msg.targetFrame,
        pad,
      };
      send(reply);
    }
  };
}
