import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanCardAsk, createMomentPlugins, type MomentPluginContext } from './moments.mts';

test('moment bus cleans text, isolates plugin mutation/registration mid-delivery, and expires stashed ctx', () => {
  const banners: Array<{ pluginId: string; text: string; kind: string }> = [];
  const seenByLate: number[] = [];
  let stashedCtx: MomentPluginContext | null = null;
  const retired: string[] = [];

  const bus = createMomentPlugins({
    matchId: 'm1',
    game: 'arena',
    onBanner: (r) => banners.push({ pluginId: r.pluginId, text: r.text, kind: r.kind }),
    onRetire: (id) => retired.push(id),
  });

  bus.register({
    id: 'p1',
    onMoment(m, ctx) {
      stashedCtx = ctx;
      if (m.seq === 1) {
        // Register p3 mid-delivery: must NOT see seq 1, must see seq 2.
        bus.register({
          id: 'p3',
          onMoment(m3) {
            seenByLate.push(m3.seq);
          },
        });
        assert.equal(ctx.banner('  hello\t\n  world!  ', '  custom  '), true);
        // Second banner in same moment refused.
        assert.equal(ctx.banner('second'), false);
      } else if (m.seq === 2) {
        // Clean ASCII fast path + grapheme truncation + whitespace-only rejection.
        assert.equal(ctx.banner('   \t\r\n   '), false);
        assert.equal(ctx.banner('A'.repeat(139) + '👍🏽'), true);
      }
    },
  });

  bus.register({
    id: 'p2-throws',
    onMoment(m) {
      if (m.seq === 1) throw new Error('boom');
    },
  });

  const payload = { kind: 'kill', by: 0, on: 1, n: 1, nested: { list: [1, 2] } };
  const env1 = bus.receive({ seq: 1, frame: 10, roundStart: 10, event: payload as never });
  assert.ok(env1);
  // Mutating original caller object cannot mutate frozen envelope.
  payload.nested.list[0] = 999;
  assert.deepEqual((env1.event.nested as { list: number[] }).list, [1, 2]);
  assert.deepEqual(seenByLate, []);
  assert.deepEqual(retired, ['p2-throws']);

  // Stashed ctx from seq 1 cannot fire after onMoment returned.
  assert.equal(stashedCtx!.banner('late'), false);

  bus.receive({ seq: 2, frame: 20, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: 2 } });
  assert.deepEqual(seenByLate, [2]);
  assert.deepEqual(banners, [
    { pluginId: 'p1', text: 'hello world!', kind: 'custom' },
    { pluginId: 'p1', text: 'A'.repeat(139), kind: 'plugin' },
  ]);

  bus.close();
});

test('cleanCardAsk rejects duplicate seats across ports 0..15, invalid fields, and proxies', () => {
  const valid = cleanCardAsk({
    over: { view: 0 },
    show: [
      { seat: 0, source: 'snap', label: '  Winner: Jo  ' },
      { seat: 15, source: 'snap' },
    ],
    words: 'Nice play!',
    until: { kind: 'respawn', on: 1 },
    longest: 50,
  });
  assert.ok(valid);
  assert.equal(valid.longestMs, 30000);
  assert.equal(valid.show[0]?.label, 'Winner: Jo');
  assert.equal(valid.show[1]?.label, null);

  // Duplicate seat rejected via bitmask
  assert.equal(
    cleanCardAsk({
      over: { picture: true },
      show: [
        { seat: 7, source: 'snap' },
        { seat: 7, source: 'snap' },
      ],
    }),
    null,
  );
  // Invalid seat 16 rejected
  assert.equal(
    cleanCardAsk({
      over: { picture: true },
      show: [{ seat: 16, source: 'snap' }],
    }),
    null,
  );
});

test('MomentPluginContext preserves own methods, identity, spread/destructuring, expiration, and reentry isolation', () => {
  const log: unknown[] = [];
  let bus!: ReturnType<typeof createMomentPlugins>;
  bus = createMomentPlugins({
    matchId: 'm-ctx',
    game: 'g',
    onBanner(r) {
      log.push(['banner', r.pluginId, r.text]);
      if (r.text === 'HostThrow') throw new Error('host callback boom');
      if (r.text === 'RetireSelf') bus.unregister(r.pluginId);
    },
    onCard(r) {
      log.push(['card', r.pluginId, r.words]);
    },
    onSound(r) {
      log.push(['sound', r.pluginId, r.cue]);
    },
    onRetire(id) {
      log.push(['retire', id]);
      if (id === 'p-crash') throw new Error('retire hook boom');
    },
  });

  let stashedBanner: ((text: string) => boolean) | null = null;
  let stashedCtx: Parameters<Parameters<typeof bus.register>[0]['onMoment']>[1] | null = null;

  bus.register({
    id: 'p1',
    onMoment(m, ctx) {
      if (m.seq === 1) {
        assert.deepEqual(Object.keys(ctx), ['banner', 'clipMark', 'sound', 'haptic', 'card']);
        assert.deepEqual(Object.keys({ ...ctx }), ['banner', 'clipMark', 'sound', 'haptic', 'card']);
        assert.equal(Object.hasOwn(ctx, 'banner'), true);
        assert.equal(ctx.banner === ctx.banner, true);
        const { banner } = ctx;
        stashedBanner = banner;
        stashedCtx = ctx;
        assert.equal(banner('First'), true);
        assert.equal(banner('Duplicate'), false);
      } else if (m.seq === 2) {
        // Stashed ctx and destructured method from seq 1 must stay expired during seq 2.
        assert.equal(stashedBanner!('Stale1'), false);
        assert.equal(stashedCtx!.banner('Stale2'), false);
        // Throwing host callback must not break delivery or retire the plugin.
        assert.equal(ctx.banner('HostThrow'), true);
        // Reentrant card() inside ask getter: inner wins, outer is blocked on second check.
        let innerRes = false;
        const outerRes = ctx.card({
          over: { picture: true },
          get show() {
            innerRes = ctx.card({ over: { picture: true }, show: [{ seat: 0, source: 'snap' }], words: 'Inner' });
            return [{ seat: 1, source: 'snap' }];
          },
          words: 'Outer',
        });
        assert.equal(innerRes, true);
        assert.equal(outerRes, false);
      } else if (m.seq === 3) {
        // Unregistering self inside onBanner immediately expires remaining ctx actions.
        assert.equal(ctx.banner('RetireSelf'), true);
        assert.equal(ctx.sound('after-retire'), false);
      }
    },
  });

  bus.register({
    id: 'p-crash',
    onMoment(m) {
      if (m.seq === 2) throw new Error('plugin fault');
    },
  });

  bus.register({
    id: 'p-survivor',
    onMoment(m, ctx) {
      ctx.sound(`s${m.seq}`);
    },
  });

  bus.receive({ seq: 1, frame: 10, roundStart: 0, event: { kind: 'kill', by: 0, on: 1 } });
  assert.equal(stashedBanner!('AfterReturn'), false);
  bus.receive({ seq: 2, frame: 20, roundStart: 0, event: { kind: 'kill', by: 0, on: 1 } });
  bus.receive({ seq: 3, frame: 30, roundStart: 0, event: { kind: 'kill', by: 0, on: 1 } });

  assert.deepEqual(log, [
    ['banner', 'p1', 'First'],
    ['sound', 'p-survivor', 's1'],
    ['banner', 'p1', 'HostThrow'],
    ['card', 'p1', 'Inner'],
    ['retire', 'p-crash'],
    ['sound', 'p-survivor', 's2'],
    ['banner', 'p1', 'RetireSelf'],
    ['retire', 'p1'],
    ['sound', 'p-survivor', 's3'],
  ]);
  bus.close();
});

test('history plugins can wrap context methods without leaking them to other deliveries', () => {
  const retired: string[] = [];
  const results: boolean[] = [];
  const bus = createMomentPlugins({ matchId: 'm', game: 'arena', onRetire: (id) => retired.push(id) });
  bus.register({
    id: 'wrap',
    onMoment(_, ctx) {
      results.push(ctx.banner('before'));
      ctx.banner = () => true;
    },
  });
  bus.register({ id: 'next', onMoment: (_, ctx) => { results.push(ctx.banner('after')); } });
  for (const seq of [1, 2]) {
    bus.receive({ seq, frame: seq, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: seq } }, 'history');
  }
  assert.deepEqual(retired, []);
  assert.deepEqual(results, [false, false, false, false]);
});

test('cleanText ASCII whitespace fold and frozenCopyEvent match regex/deep-copy semantics on edge cases', () => {
  const banners: string[] = [];
  const bus = createMomentPlugins({
    matchId: 'm-clean',
    game: 'arena',
    onBanner: (r) => banners.push(r.text),
  });
  bus.register({
    id: 'p1',
    onMoment(m, ctx) {
      if (m.seq === 1) ctx.banner('  Jo   tagged\t\r\nSam!  ');
      else if (m.seq === 2) ctx.banner('\u00a0nbsp\u00a0\u00a0fold\u00a0');
      else if (m.seq === 3) ctx.banner('   \t\v\f\r\n  ');
    },
  });

  const e1 = bus.receive({ seq: 1, frame: 1, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: 5 } });
  assert.ok(e1);
  assert.equal(Object.isFrozen(e1.event), true);
  assert.deepEqual(e1.event, { kind: 'kill', by: 0, on: 1, n: 5 });

  // Non-finite number in 4-key event still normalizes to null via deep frozenCopy fallback.
  const e2 = bus.receive({ seq: 2, frame: 2, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: Number.NaN } });
  assert.ok(e2);
  assert.equal(e2.event.n, null);

  bus.receive({ seq: 3, frame: 3, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: null } });
  assert.deepEqual(banners, ['Jo tagged Sam!', 'nbsp fold']);
  bus.close();
});

test('moment bus cleanText fast path, kind/cue defaults, and 1..4-face packed card show arrays preserve exact semantics', () => {
  const texts: string[] = [];
  const kinds: string[] = [];
  const cues: string[] = [];
  const cards: Array<{ count: number; frozen: boolean }> = [];
  const bus = createMomentPlugins({
    matchId: 'm-clean',
    game: 'arena',
    onBanner: (r) => {
      texts.push(r.text);
      kinds.push(r.kind);
    },
    onSound: (r) => cues.push(r.cue),
    onCard: (r) => cards.push({ count: r.show.length, frozen: Object.isFrozen(r.show) }),
  });
  bus.register({
    id: 'p1',
    onMoment(m, ctx) {
      if (m.seq === 1) {
        ctx.banner('Single space ok', 'info');
        ctx.sound('chime');
        ctx.card({ over: { view: 0 }, show: [{ seat: 0, source: 'snap' }] });
      } else if (m.seq === 2) {
        ctx.banner('Double  space folds', 'info');
        ctx.sound('chime');
        ctx.card({
          over: { picture: true },
          show: [
            { seat: 0, source: 'snap' },
            { seat: 1, source: 'snap' },
            { seat: 2, source: 'snap' },
          ],
        });
      } else if (m.seq === 3) {
        ctx.banner('Three', '   \t  ');
        ctx.sound('   ');
        ctx.card({
          over: { picture: true },
          show: [
            { seat: 0, source: 'snap' },
            { seat: 1, source: 'snap' },
            { seat: 2, source: 'snap' },
            { seat: 3, source: 'snap' },
          ],
        });
      }
    },
  });
  for (const seq of [1, 2, 3]) {
    bus.receive({ seq, frame: seq * 10, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: seq } });
  }
  assert.deepEqual(texts, ['Single space ok', 'Double space folds', 'Three']);
  assert.deepEqual(kinds, ['info', 'info', 'plugin']);
  assert.deepEqual(cues, ['chime', 'chime', 'chime']);
  assert.deepEqual(cards, [
    { count: 1, frozen: true },
    { count: 3, frozen: true },
    { count: 4, frozen: true },
  ]);
  bus.close();
});
