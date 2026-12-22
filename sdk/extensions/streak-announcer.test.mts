import assert from 'node:assert/strict';
import test from 'node:test';
import { playPlugin } from './kit.mts';
import { createMomentPlugins } from './moments.mts';
import { createStreakAnnouncerPlugin } from './streak-announcer.mts';

test('streak-announcer fires rampage/unstoppable banners and clip marks, and resets when KOed or on new round', () => {
  const { requests, stats } = playPlugin(createStreakAnnouncerPlugin(), {
    game: 'goldeneye',
    labels: ['Jo', 'Sam', 'Alex', 'Bot 4'],
    messages: [
      { seq: 1, frame: 100, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      { seq: 2, frame: 200, roundStart: 10, event: { kind: 'kill', by: 0, on: 2, n: null } },
      { seq: 3, frame: 300, roundStart: 10, event: { kind: 'kill', by: 0, on: 3, n: null } },
      { seq: 4, frame: 400, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      { seq: 5, frame: 500, roundStart: 10, event: { kind: 'kill', by: 0, on: 2, n: null } },
      { seq: 6, frame: 600, roundStart: 10, event: { kind: 'kill', by: 1, on: 0, n: null } },
      { seq: 7, frame: 700, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      { seq: 8, frame: 800, roundStart: 750, event: { kind: 'kill', by: 0, on: 2, n: null } },
    ],
  });
  assert.deepEqual(stats, { plugins: 1, faults: 0, delivered: 8, actions: 11 });
  assert.deepEqual(
    requests.map(({ type, request }) => [
      type,
      request.frame,
      'text' in request ? request.text : 'cue' in request ? request.cue : 'kind' in request ? request.kind : null,
    ]),
    [
      ['banner', 300, 'Jo is on a 3-tag rampage!'],
      ['clipMark', 300, 'Jo is on a 3-tag rampage!'],
      ['sound', 300, 'streak'],
      ['haptic', 300, 'streak'],
      ['banner', 500, 'Jo is UNSTOPPABLE (5 tags in a row)!'],
      ['clipMark', 500, 'Jo is UNSTOPPABLE (5 tags in a row)!'],
      ['sound', 500, 'streak'],
      ['haptic', 500, 'streak'],
      ['banner', 700, 'Rivalry heating up: Jo vs Sam!'],
      ['clipMark', 700, 'Rivalry heating up: Jo vs Sam!'],
      ['sound', 700, 'rivalry'],
    ],
  );
});

test('streak-announcer detects comeback leads, fastest laps, and back-and-forth rivalries', () => {
  const banners: string[] = [];
  const marks: string[] = [];

  const bus = createMomentPlugins({
    matchId: 'mk64-1',
    game: 'mk64',
    actorLabel: (port) => ['You', 'Sam', 'Bot 3'][port] ?? null,
    onBanner: (r) => banners.push(r.text),
    onClipMark: (r) => marks.push(r.text),
  });
  bus.register(createStreakAnnouncerPlugin());

  // Sam passes You -> You lost lead. Then You pass Sam -> Comeback lead!
  bus.receive({ seq: 1, frame: 200, roundStart: 60, event: { kind: 'lead', by: 1, on: 0 } });
  assert.equal(banners.length, 0);
  bus.receive({ seq: 2, frame: 350, roundStart: 60, event: { kind: 'lead', by: 0, on: 1 } });
  assert.deepEqual(banners, ['Comeback lead! You reclaim 1st!']);
  assert.deepEqual(marks, ['Comeback lead! You reclaim 1st!']);

  // First lap sets baseline; slower lap stays quiet; faster lap announces!
  bus.receive({ seq: 3, frame: 1800, roundStart: 60, event: { kind: 'lap', by: 0, n: 35000 } });
  bus.receive({ seq: 4, frame: 1900, roundStart: 60, event: { kind: 'lap', by: 1, n: 36500 } });
  assert.equal(banners.length, 1);
  bus.receive({ seq: 5, frame: 3600, roundStart: 60, event: { kind: 'lap', by: 1, n: 33250 } });
  assert.equal(banners.at(-1), 'New fastest lap! Sam · 0:33.250');

  // Rivalry on combat swaps (3 alternating KOs between 0 and 1).
  bus.receive({ seq: 6, frame: 4000, roundStart: 3900, event: { kind: 'ko', by: 0, on: 1 } });
  bus.receive({ seq: 7, frame: 4100, roundStart: 3900, event: { kind: 'ko', by: 1, on: 0 } });
  bus.receive({ seq: 8, frame: 4200, roundStart: 3900, event: { kind: 'ko', by: 0, on: 1 } });
  assert.equal(banners.at(-1), 'Rivalry heating up: You vs Sam!');

  bus.close();
});
