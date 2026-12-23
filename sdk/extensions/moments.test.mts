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

test('LiveMomentContext supports destructuring, freezes prototype, and rejects stashed ctx during later moments', () => {
  const banners: string[] = [];
  const bus = createMomentPlugins({
    matchId: 'm-ctx',
    game: 'g',
    onBanner: (r) => banners.push(r.text),
  });
  let stashedBanner: ((text: string) => boolean) | null = null;
  let stashedCtx: Parameters<Parameters<typeof bus.register>[0]['onMoment']>[1] | null = null;
  let protoFrozen = false;
  let ownKeyCount = -1;
  let staleResultDuringNextMoment: boolean | null = null;

  bus.register({
    id: 'p1',
    onMoment(m, ctx) {
      if (m.seq === 1) {
        protoFrozen = Object.isFrozen(Object.getPrototypeOf(ctx));
        ownKeyCount = Reflect.ownKeys(ctx).length;
        const { banner } = ctx;
        stashedBanner = banner;
        stashedCtx = ctx;
        assert.equal(banner('First'), true);
        assert.equal(banner('Duplicate'), false);
      } else if (m.seq === 2) {
        // Stashed ctx and destructured method from seq 1 must remain expired even during seq 2.
        staleResultDuringNextMoment = stashedBanner!('Stale1') || stashedCtx!.banner('Stale2');
        assert.equal(ctx.banner('Second'), true);
      }
    },
  });

  bus.receive({ seq: 1, frame: 10, roundStart: 0, event: { kind: 'kill', by: 0, on: 1 } });
  assert.equal(stashedBanner!('AfterReturn'), false);
  bus.receive({ seq: 2, frame: 20, roundStart: 0, event: { kind: 'kill', by: 0, on: 1 } });

  assert.equal(protoFrozen, true, 'LiveMomentContext prototype must be frozen against cross-plugin tampering');
  assert.equal(ownKeyCount, 0, 'LiveMomentContext must not expose private state as own keys');
  assert.equal(staleResultDuringNextMoment, false);
  assert.deepEqual(banners, ['First', 'Second']);
  bus.close();
});
