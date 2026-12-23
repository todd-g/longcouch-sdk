// Internal fast-path wire decoder for provider.mts on the live bot.input hot path.
// Not part of the public @longcouch/sdk/bots API surface.
// Preserves full getter-free Object.getOwnPropertyDescriptor security; any
// non-happy-path payload returns UNMATCHED_BOT_INPUT / null so provider.mts
// falls back to parseBotEnvelope + validatePadInput for exact error classification.
import { NEUTRAL_PAD, PROTOCOL_VERSION, type ControlLimits, type PadInput, type Slot } from './protocol.mts';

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
  if (!isPlainObject(raw) || Object.keys(raw).length !== 6) return UNMATCHED_BOT_INPUT;
  const dKind = Object.getOwnPropertyDescriptor(raw, 'kind');
  if (!dKind || !dKind.enumerable || !('value' in dKind) || dKind.value !== 'bot.input') return UNMATCHED_BOT_INPUT;
  const dVer = Object.getOwnPropertyDescriptor(raw, 'version');
  if (!dVer || !dVer.enumerable || !('value' in dVer) || dVer.value !== PROTOCOL_VERSION) return UNMATCHED_BOT_INPUT;
  const dSeat = Object.getOwnPropertyDescriptor(raw, 'seat');
  if (!dSeat || !dSeat.enumerable || !('value' in dSeat) || dSeat.value !== expectedSeat) return UNMATCHED_BOT_INPUT;
  const dGen = Object.getOwnPropertyDescriptor(raw, 'generation');
  if (!dGen || !dGen.enumerable || !('value' in dGen) || dGen.value !== expectedGeneration) return UNMATCHED_BOT_INPUT;
  const dTf = Object.getOwnPropertyDescriptor(raw, 'targetFrame');
  if (!dTf || !dTf.enumerable || !('value' in dTf) || dTf.value !== expectedTargetFrame) return UNMATCHED_BOT_INPUT;
  const dPad = Object.getOwnPropertyDescriptor(raw, 'pad');
  if (!dPad || !dPad.enumerable || !('value' in dPad)) return UNMATCHED_BOT_INPUT;
  return dPad.value;
}

/**
 * Validates an untrusted pad object without allocating a ValidationResult wrapper.
 * Returns a frozen PadInput when valid, or null so the caller can invoke
 * validatePadInput() for the exact failure reason.
 */
export function validatePadDirect(rawPad: unknown, controls: ControlLimits): Readonly<PadInput> | null {
  if (!isPlainObject(rawPad) || Object.keys(rawPad).length !== 5) return null;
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

  const buttons = dB.value;
  const lx = dLx.value;
  const ly = dLy.value;
  const cx = dCx.value;
  const cy = dCy.value;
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
    !Number.isInteger(buttons) ||
    !Number.isInteger(lx) ||
    !Number.isInteger(ly) ||
    !Number.isInteger(cx) ||
    !Number.isInteger(cy)
  ) {
    return null;
  }
  if (buttons < 0 || buttons > 0xffffffff) return null;
  if (((buttons & controls.buttonMask) >>> 0) !== (buttons >>> 0)) return null;
  if (lx < controls.stickMin || lx > controls.stickMax || ly < controls.stickMin || ly > controls.stickMax) {
    return null;
  }
  if (cx < controls.cStickMin || cx > controls.cStickMax || cy < controls.cStickMin || cy > controls.cStickMax) {
    return null;
  }
  if (buttons === 0 && lx === 0 && ly === 0 && cx === 0 && cy === 0) return NEUTRAL_PAD;
  return Object.freeze({
    buttons: buttons === 0 ? 0 : buttons,
    lx: lx === 0 ? 0 : lx,
    ly: ly === 0 ? 0 : ly,
    cx: cx === 0 ? 0 : cx,
    cy: cy === 0 ? 0 : cy,
  });
}
