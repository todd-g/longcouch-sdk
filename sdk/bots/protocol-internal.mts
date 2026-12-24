// Internal fast-path wire decoder for provider.mts on the live bot.input hot path.
// Not part of the public @longcouch/sdk/bots API surface.
// Preserves full getter-free property inspection security; any non-happy-path payload
// returns UNMATCHED_BOT_INPUT / null so provider.mts falls back to parseBotEnvelope +
// validatePadInput for exact error classification.
import { PROTOCOL_VERSION, type ControlLimits, type PadInput, type Slot } from './protocol.mts';
import { NEUTRAL_PAD, TRUSTED_FROZEN_PADS, freezePadValues, freezeTrustedBotPad } from './inspect-internal.mts';

export { freezePadValues, freezeTrustedBotPad };

export const UNMATCHED_BOT_INPUT: unique symbol = Symbol('unmatched-bot-input');

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  return true;
}

/**
 * Extracts `raw.pad` from a happy-path `bot.input` envelope that matches the
 * expected seat, generation, and targetFrame without allocating a ParsedBotEnvelope.
 * Returns UNMATCHED_BOT_INPUT for any non-matching or non-`bot.input` envelope.
 */
export function extractMatchingBotInputRawPad(
  raw: unknown,
  expectedSeat: Slot,
  expectedGeneration: number,
  expectedTargetFrame: number,
): unknown {
  if (!isPlainObject(raw)) return UNMATCHED_BOT_INPUT;
  if (Object.keys(raw).length !== 6) return UNMATCHED_BOT_INPUT;
  const dKind = Object.getOwnPropertyDescriptor(raw, 'kind');
  if (!dKind || !dKind.enumerable || !('value' in dKind) || dKind.value !== 'bot.input') {
    return UNMATCHED_BOT_INPUT;
  }
  const dVer = Object.getOwnPropertyDescriptor(raw, 'version');
  if (!dVer || !dVer.enumerable || !('value' in dVer) || dVer.value !== PROTOCOL_VERSION) {
    return UNMATCHED_BOT_INPUT;
  }
  const dSeat = Object.getOwnPropertyDescriptor(raw, 'seat');
  if (!dSeat || !dSeat.enumerable || !('value' in dSeat) || dSeat.value !== expectedSeat) {
    return UNMATCHED_BOT_INPUT;
  }
  const dGen = Object.getOwnPropertyDescriptor(raw, 'generation');
  if (!dGen || !dGen.enumerable || !('value' in dGen) || dGen.value !== expectedGeneration) {
    return UNMATCHED_BOT_INPUT;
  }
  const dTf = Object.getOwnPropertyDescriptor(raw, 'targetFrame');
  if (!dTf || !dTf.enumerable || !('value' in dTf) || dTf.value !== expectedTargetFrame) {
    return UNMATCHED_BOT_INPUT;
  }
  const dPad = Object.getOwnPropertyDescriptor(raw, 'pad');
  if (!dPad || !dPad.enumerable || !('value' in dPad)) return UNMATCHED_BOT_INPUT;
  return dPad.value;
}

function checkPadValues(
  buttons: unknown,
  lx: unknown,
  ly: unknown,
  cx: unknown,
  cy: unknown,
  controls: ControlLimits,
): Readonly<PadInput> | null {
  if (
    typeof buttons !== 'number' ||
    typeof lx !== 'number' ||
    typeof ly !== 'number' ||
    typeof cx !== 'number' ||
    typeof cy !== 'number'
  ) {
    return null;
  }
  if (
    (buttons >>> 0) !== buttons ||
    (lx | 0) !== lx ||
    (ly | 0) !== ly ||
    (cx | 0) !== cx ||
    (cy | 0) !== cy
  ) {
    return null;
  }
  if (((buttons & controls.buttonMask) >>> 0) !== buttons) return null;
  if (lx < controls.stickMin || lx > controls.stickMax || ly < controls.stickMin || ly > controls.stickMax) {
    return null;
  }
  if (cx < controls.cStickMin || cx > controls.cStickMax || cy < controls.cStickMin || cy > controls.cStickMax) {
    return null;
  }
  return freezePadValues(buttons, lx, ly, cx, cy);
}

/**
 * Validates an untrusted pad object without allocating a ValidationResult wrapper.
 * Returns a frozen PadInput when valid, or null so the caller can invoke
 * validatePadInput() for the exact failure reason.
 */
export function validatePadDirect(rawPad: unknown, controls: ControlLimits): Readonly<PadInput> | null {
  if (rawPad === NEUTRAL_PAD) return NEUTRAL_PAD;
  if (typeof rawPad === 'object' && rawPad !== null && TRUSTED_FROZEN_PADS.has(rawPad as Readonly<PadInput>)) {
    const p = rawPad as Readonly<PadInput>;
    if (
      (p.buttons >>> 0) !== p.buttons ||
      (p.lx | 0) !== p.lx ||
      (p.ly | 0) !== p.ly ||
      (p.cx | 0) !== p.cx ||
      (p.cy | 0) !== p.cy
    ) {
      return null;
    }
    if (((p.buttons & controls.buttonMask) >>> 0) !== p.buttons) return null;
    if (
      !(
        p.lx >= controls.stickMin &&
        p.lx <= controls.stickMax &&
        p.ly >= controls.stickMin &&
        p.ly <= controls.stickMax
      )
    ) {
      return null;
    }
    if (
      !(
        p.cx >= controls.cStickMin &&
        p.cx <= controls.cStickMax &&
        p.cy >= controls.cStickMin &&
        p.cy <= controls.cStickMax
      )
    ) {
      return null;
    }
    return p;
  }
  if (!isPlainObject(rawPad)) return null;
  if (Object.keys(rawPad).length !== 5) return null;
  const dB = Object.getOwnPropertyDescriptor(rawPad, 'buttons');
  const dLx = Object.getOwnPropertyDescriptor(rawPad, 'lx');
  const dLy = Object.getOwnPropertyDescriptor(rawPad, 'ly');
  const dCx = Object.getOwnPropertyDescriptor(rawPad, 'cx');
  const dCy = Object.getOwnPropertyDescriptor(rawPad, 'cy');
  if (
    !dB ||
    !dLx ||
    !dLy ||
    !dCx ||
    !dCy ||
    !dB.enumerable ||
    !dLx.enumerable ||
    !dLy.enumerable ||
    !dCx.enumerable ||
    !dCy.enumerable ||
    !('value' in dB) ||
    !('value' in dLx) ||
    !('value' in dLy) ||
    !('value' in dCx) ||
    !('value' in dCy)
  ) {
    return null;
  }
  return checkPadValues(dB.value, dLx.value, dLy.value, dCx.value, dCy.value, controls);
}
