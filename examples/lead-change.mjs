// A synthetic reader and a real plugin bus. No game, WebRTC or camera required.
import assert from 'node:assert/strict';
import { confirmedReader } from '@longcouch/sdk/events';
import { createMomentPlugins } from '@longcouch/sdk/plugins';

const banners = [];
const bus = createMomentPlugins({
  game: 'race', matchId: 'demo',
  onBanner: ({ text }) => banners.push(text),
});
bus.register({
  id: 'leader',
  onMoment(moment, ctx) {
    if (moment.kind === 'lead') ctx.banner(moment.byLabel + ' takes the lead');
  },
});
const journal = confirmedReader({
  game: 'race', signature: [],
  observe: () => ({ phase: 'play' }),
  watch(memory, seen, emit) {
    const leader = memory.u32(0);
    const previous = seen.get('leader');
    if (previous !== undefined && previous !== leader) {
      emit({ kind: 'lead', by: leader, on: previous, n: null });
    }
    seen.set('leader', leader);
  },
}, event => bus.receive(event));

function run(from, to, leader) {
  for (let f = from; f <= to; f++) journal.step(f, () => leader);
}
run(1, 8, 0);
journal.confirm(8);
run(9, 16, 1); // initially it looks as though player 2 has passed
assert.deepEqual(banners, []);
run(13, 16, 0); // late input removes that pass
journal.confirm(16);
assert.deepEqual(banners, []);
run(17, 24, 2);
journal.confirm(24);
assert.deepEqual(banners, ['Player 3 takes the lead']);
console.log('Only the confirmed pass reached the banner plugin.', banners);
bus.close();
