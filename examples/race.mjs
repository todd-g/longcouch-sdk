// Both packages are installed by scripts/bridge.mjs outside either checkout.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openRustN64Machine, ZERO_INPUT } from '@longcouch/n64';
import { confirmedReader } from '@longcouch/sdk/events';
import { createMomentPlugins } from '@longcouch/sdk/plugins';
import { createBotControllerProvider, createReplayController } from '@longcouch/sdk/bots';
import firstPass from './first-pass.mjs';
import { makeSteeringBot, schema } from './steer.mjs';

const wasm = readFileSync(new URL(import.meta.resolve('@longcouch/n64/core.wasm')));
const rom = readFileSync(new URL('./race.bin', import.meta.url));
const game = 'three-frames-late';
const options = { wasm, rom, gameId: game, contentId: 'four', activeSlots: [0,1],
  delay: 2, rollbackMax: 12, rdpWorkers: 0, ramMiB: 4 };
const banners = [];
const bus = createMomentPlugins({ game, matchId: 'round-1', onBanner: request => banners.push(request) });
bus.register(firstPass());

// Only valid for the fixture compiled from sunset/four.c. Each seat occupies 64 bytes.
const seat = n => 0x8000f900 + 64 * n;
const reader = confirmedReader({
  game, signature: [],
  observe: mem => ({ phase: mem.u32(seat(0)) === 1 ? 'play' : 'idle' }),
  watch(mem, seen, emit) {
    const leader = [0,1,2,3].find(n => mem.u32(seat(n) + 44) === 1);
    if (leader === undefined) return;
    const previous = seen.get('leader');
    if (previous !== undefined && previous !== leader) emit({ kind: 'lead', by: leader, on: previous, n: null });
    seen.set('leader', leader);
  },
}, event => bus.receive(event));

const bots = createBotControllerProvider({ clock: () => 0 });
bots.assignSeat(1, { endpoint: makeSteeringBot(), observationSchema: schema });
let guest, reference, replayed = 0;
try {
  reference = await openRustN64Machine(options);
  guest = await openRustN64Machine({
    ...options, onBoundary({ frame, replay }) {
      if (replay) replayed++;
      reader.step(frame, guest.memory('rdram').read32);
    },
  });
  const held = [];
  const accepted = [];
  for (let frame = 0; frame < 32; frame++) {
    const local = { ...ZERO_INPUT, buttons: Number(frame >= 1 && frame <= 4) };
    // Player two coasts until the bot takes the seat. Only the reference host decides.
    let remote = ZERO_INPUT;
    if (frame >= 13) {
      const x = reference.memory('rdram').read32(seat(1) + 12) | 0;
      const observation = { schema, view: 'player', fields: { lateralOffset: x / 1664 } };
      assert.ok(bots.dispatch(1, { sourceFrame: frame, targetFrame: frame, observation }).ok);
      remote = bots.collect(1, frame).pad;
      accepted.push(remote);
    }
    const expected = reference.step({ pads: { 0: local, 1: remote } });
    held.push({ slot: 1, frame, pad: remote });
    const late = frame >= 13 && frame < 16;
    const actual = guest.step({ pads: { 0: local }, arrivals: late ? [] : held.splice(0) });
    if (frame === 15) assert.equal(actual.confirmed, false);
    // The script knows the only gap. Do not advance the journal past it.
    if (!late) {
      assert.ok(actual.confirmed);
      assert.equal(actual.checkpointHash, expected.checkpointHash, 'tick ' + actual.frame);
      reader.confirm(actual.frame);
    }
  }
  assert.equal(guest.diagnostics().rollbacks, 1);
  assert.equal(replayed, 1);
  assert.equal(reader.status().through, 32);
  assert.deepEqual(guest.memory('rdram').readBytes(), reference.memory('rdram').readBytes());
  const tape = createReplayController(bots.exportTape());
  accepted.forEach((pad, i) => assert.deepEqual(tape.padFor(1, i + 13).pad, pad));
  assert.deepEqual(banners.map(b => b.text), ['Player 2 takes the lead']);
  console.log('32 ticks · 19 bot inputs · 1 correction · equal RAM ·', banners[0].text, 'at tick', banners[0].frame);
} finally {
  guest?.close();
  reference?.close();
  bus.close();
  await bots.close();
}
