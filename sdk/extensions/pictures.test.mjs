import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMomentPlugins } from '@longcouch/sdk/plugins';

test('face requests reach the host as frozen descriptions and unrecognized sources stay blocked', () => {
  const seen = [];
  const bus = createMomentPlugins({ matchId: 'test', game: 'test', onPictures: (r) => seen.push(r) });
  for (const show of ['face', 'unknown']) {
    bus.register({ id: show, pictures: [{ surface: 'test.heads', show }], onMoment() {} });
  }
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].asks, [{ surface: 'test.heads', show: 'face', who: 'each' }]);
  assert.ok(Object.isFrozen(seen[0].asks[0]));
  bus.close();
});
