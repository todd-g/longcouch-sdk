import assert from 'node:assert/strict';
import test from 'node:test';
import type { MatchResult } from '../results/types.ts';
import { playPlugin } from './kit.mts';
import { GAME_GENRE_MAP, validateExtensionMeta } from './manifest.mts';
import { createMomentPlugins } from './moments.mts';
import {
  CASUAL_ACHIEVEMENTS_META,
  DEFAULT_CASUAL_ACHIEVEMENTS,
  createCasualAchievementsPlugin,
  type AchievementRule,
  type AchievementStore,
  type AchievementUnlock,
} from './achievements.mts';

function makeResult(overrides: Partial<MatchResult> = {}): MatchResult {
  return {
    game: 'rally-sprint',
    mode: 'versus',
    verified: true,
    players: [
      { port: 0, place: 1, team: null, stats: {} },
      { port: 1, place: 2, team: null, stats: {} },
    ],
    winners: [0],
    summary: 'Player 1 wins',
    ...overrides,
  };
}

function createMemoryStore(initial: ReadonlyArray<readonly [string, number | null]> = []): AchievementStore & {
  readonly recorded: AchievementUnlock[];
} {
  const keys = new Set<string>(initial.map(([id, seat]) => `${id}|${seat === null ? 'global' : seat}`));
  const recorded: AchievementUnlock[] = [];
  return {
    recorded,
    hasUnlocked(id, seat) {
      return keys.has(`${id}|${seat === null ? 'global' : seat}`);
    },
    recordUnlock(unlock) {
      recorded.push(unlock);
      keys.add(`${unlock.id}|${unlock.seat === null ? 'global' : unlock.seat}`);
    },
  };
}

test('metadata and default achievement rules are valid, frozen, and cross-game', () => {
  assert.equal(validateExtensionMeta(CASUAL_ACHIEVEMENTS_META), CASUAL_ACHIEVEMENTS_META);
  assert.equal(CASUAL_ACHIEVEMENTS_META.type, 'moment-plugin');
  assert.deepEqual(CASUAL_ACHIEVEMENTS_META.scope, { kind: 'all' });
  assert.equal(CASUAL_ACHIEVEMENTS_META.defaultEnabled, true);

  assert.equal(Object.isFrozen(DEFAULT_CASUAL_ACHIEVEMENTS), true);
  assert.deepEqual(
    DEFAULT_CASUAL_ACHIEVEMENTS.map((r) => r.id),
    [
      'first-strike',
      'on-a-heater',
      'highlight-shot',
      'final-stretch-pass',
      'photo-finish',
      'comeback-kid',
      'three-peat',
      'full-couch',
    ],
  );
  for (const rule of DEFAULT_CASUAL_ACHIEVEMENTS) {
    assert.equal(Object.isFrozen(rule), true);
    assert.deepEqual(rule.scope, { kind: 'all' });
  }
});

test('live awards: first-strike and on-a-heater with round reset, interruptions, and port 0', () => {
  const notified: AchievementUnlock[] = [];
  const plugin = createCasualAchievementsPlugin({ onUnlock: (u) => notified.push(u) });

  const { requests, stats } = playPlugin(plugin, {
    game: 'arena-clash',
    labels: ['Jo', 'Sam', 'Alex', 'Kai'],
    messages: [
      // Round 1: unknown actor and self-kill must not claim first-strike or crash.
      { seq: 1, frame: 100, roundStart: 10, event: { kind: 'kill', by: null, on: 1, n: null } },
      { seq: 2, frame: 150, roundStart: 10, event: { kind: 'kill', by: 1, on: 1, n: null } },
      // Port 0 gets 1st kill -> first-strike.
      { seq: 3, frame: 200, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      // Unrelated moment does not break kill/ace heater streak.
      { seq: 4, frame: 250, roundStart: 10, event: { kind: 'pop', by: 2, on: null, n: 1 } },
      // Port 0 gets 2nd and 3rd consecutive kills -> on-a-heater.
      { seq: 5, frame: 300, roundStart: 10, event: { kind: 'kill', by: 0, on: 2, n: null } },
      { seq: 6, frame: 400, roundStart: 10, event: { kind: 'kill', by: 0, on: 3, n: null } },
      // 4th kill in same round does NOT re-unlock on-a-heater.
      { seq: 7, frame: 500, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      // Port 1 gets 2 kills, interrupted by port 2, then 1 more -> no heater.
      { seq: 8, frame: 600, roundStart: 10, event: { kind: 'kill', by: 1, on: 0, n: null } },
      { seq: 9, frame: 650, roundStart: 10, event: { kind: 'kill', by: 1, on: 2, n: null } },
      { seq: 10, frame: 700, roundStart: 10, event: { kind: 'kill', by: 2, on: 1, n: null } },
      { seq: 11, frame: 750, roundStart: 10, event: { kind: 'kill', by: 1, on: 3, n: null } },
      // New round: first-strike resets; port 1 triggers first-strike on lead change.
      { seq: 12, frame: 900, roundStart: 850, event: { kind: 'lead', by: 1, on: 0, n: null } },
      // Second lead change in round 2 stays quiet.
      { seq: 13, frame: 950, roundStart: 850, event: { kind: 'lead', by: 0, on: 1, n: null } },
    ],
  });

  assert.equal(stats.faults, 0);
  assert.equal(stats.delivered, 13);
  assert.deepEqual(
    notified.map((u) => [u.id, u.seat, u.actorLabel, u.frame, u.roundId, u.tier]),
    [
      ['first-strike', 0, 'Jo', 200, '10', 'night'],
      ['on-a-heater', 0, 'Jo', 400, '10', 'night'],
      ['first-strike', 1, 'Sam', 900, '850', 'night'],
    ],
  );
  assert.deepEqual(plugin.unlocks(), notified);
  assert.equal(Object.isFrozen(notified[0]), true);

  // Each unlock emitted banner, sound, haptic, clipMark.
  assert.equal(requests.length, 12);
  assert.deepEqual(
    requests.slice(0, 4).map(({ type, request }) => [
      type,
      'frame' in request ? request.frame : null,
      'text' in request ? request.text : 'cue' in request ? request.cue : 'kind' in request ? request.kind : null,
    ]),
    [
      ['banner', 200, 'Jo unlocked First Strike!'],
      ['sound', 200, 'achievement'],
      ['haptic', 200, 'achievement'],
      ['clipMark', 200, 'Jo unlocked First Strike!'],
    ],
  );
});

test('live awards: highlight-shot (ace, eagle, holeInOne) is once per match and pairs with ace heater', () => {
  const plugin = createCasualAchievementsPlugin();

  const { stats } = playPlugin(plugin, {
    game: 'court-ace',
    labels: ['Jo', 'Sam'],
    messages: [
      // Unknown actor ace safely ignored.
      { seq: 1, frame: 100, roundStart: 0, event: { kind: 'ace', by: null, on: null, n: null } },
      // Seat 0 hits 3 consecutive aces: 1st unlocks highlight-shot, 3rd unlocks on-a-heater.
      { seq: 2, frame: 200, roundStart: 0, event: { kind: 'ace', by: 0, on: 1, n: null } },
      { seq: 3, frame: 300, roundStart: 0, event: { kind: 'ace', by: 0, on: 1, n: null } },
      { seq: 4, frame: 400, roundStart: 0, event: { kind: 'ace', by: 0, on: 1, n: null } },
      // New round in the SAME match: Seat 0 eagle must NOT re-unlock highlight-shot (oncePer: 'match').
      { seq: 5, frame: 900, roundStart: 800, event: { kind: 'eagle', by: 0, on: null, n: null } },
      // Seat 1 hits holeInOne in the same match -> unlocks highlight-shot for Seat 1.
      { seq: 6, frame: 1000, roundStart: 800, event: { kind: 'holeInOne', by: 1, on: null, n: null } },
    ],
  });

  assert.equal(stats.faults, 0);
  assert.deepEqual(
    plugin.unlocks().map((u) => [u.id, u.seat, u.tier, u.frame]),
    [
      ['highlight-shot', 0, 'milestone', 200],
      ['on-a-heater', 0, 'night', 400],
      ['highlight-shot', 1, 'milestone', 1000],
    ],
  );
});

test('live awards: final-stretch-pass triggers on late pass held to 1st and rejects early or lost leads', () => {
  // 1) Explicit lap numbers (lap >= 2): early lead held does NOT trigger; late pass held to 1st DOES.
  const pluginA = createCasualAchievementsPlugin();
  playPlugin(pluginA, {
    game: 'rally-sprint',
    labels: ['Jo', 'Sam'],
    messages: [
      // Round 1: Seat 0 takes lead on lap 1 and wins -> no final-stretch-pass (only first-strike).
      { seq: 1, frame: 100, roundStart: 0, event: { kind: 'lead', by: 0, on: 1, n: null } },
      { seq: 2, frame: 500, roundStart: 0, event: { kind: 'lap', by: 0, on: null, n: 1 } },
      { seq: 3, frame: 1000, roundStart: 0, event: { kind: 'lap', by: 0, on: null, n: 2 } },
      { seq: 4, frame: 1500, roundStart: 0, event: { kind: 'finish', by: 0, on: null, n: 1 } },
      // Round 2: Seat 1 passes on lap 2, then Seat 0 finishes 1st and Seat 1 finishes 2nd -> no unlock.
      { seq: 5, frame: 2100, roundStart: 2000, event: { kind: 'lap', by: 0, on: null, n: 2 } },
      { seq: 6, frame: 2200, roundStart: 2000, event: { kind: 'lead', by: 1, on: 0, n: null } },
      { seq: 7, frame: 2300, roundStart: 2000, event: { kind: 'finish', by: 0, on: null, n: 1 } },
      { seq: 8, frame: 2350, roundStart: 2000, event: { kind: 'finish', by: 1, on: null, n: 2 } },
      // Round 3: Lap-time style lap events (2 laps completed), then Seat 0 takes lead and finishes 1st.
      { seq: 9, frame: 3100, roundStart: 3000, event: { kind: 'lap', by: 1, on: null, n: 34200 } },
      { seq: 10, frame: 3200, roundStart: 3000, event: { kind: 'lap', by: 1, on: null, n: 33900 } },
      { seq: 11, frame: 3300, roundStart: 3000, event: { kind: 'lead', by: 0, on: 1, n: null } },
      { seq: 12, frame: 3400, roundStart: 3000, event: { kind: 'finish', by: 0, on: null, n: 101500 } },
    ],
  });

  assert.deepEqual(
    pluginA
      .unlocks()
      .filter((u) => u.id === 'final-stretch-pass')
      .map((u) => [u.seat, u.frame, u.roundId]),
    [[0, 3400, '3000']],
  );

  // 2) No lap events: taking lead late in the round (frame - roundStart >= lateRoundFrames) works too.
  const pluginB = createCasualAchievementsPlugin({ lateRoundFrames: 1200 });
  playPlugin(pluginB, {
    game: 'rally-sprint',
    labels: ['Jo', 'Sam'],
    messages: [
      { seq: 1, frame: 1300, roundStart: 100, event: { kind: 'lead', by: 1, on: 0, n: null } },
      { seq: 2, frame: 1450, roundStart: 100, event: { kind: 'finish', by: 1, on: null, n: 1 } },
    ],
  });
  assert.deepEqual(
    pluginB
      .unlocks()
      .filter((u) => u.id === 'final-stretch-pass')
      .map((u) => [u.seat, u.frame]),
    [[1, 1450]],
  );
});

test('settled match awards: photo-finish, comeback-kid, three-peat, and full-couch', () => {
  const store = createMemoryStore();
  const plugin = createCasualAchievementsPlugin({ store });
  const labels = ['Jo', 'Sam', 'Alex', 'Kai'];
  const actorLabel = (port: number) => labels[port] ?? null;

  // Match 1: photo-finish (finishTimeMs margin = 250ms), comeback-kid (trailed in 2nd half), full-couch (4 humans).
  const m1 = plugin.evaluateResult(
    makeResult({
      game: 'rally-sprint',
      players: [
        { port: 0, place: 1, team: null, stats: { finishTimeMs: 90000 } },
        { port: 1, place: 2, team: null, stats: { finishTimeMs: 90250 } },
        { port: 2, place: 3, team: null, stats: { finishTimeMs: 93000 } },
        { port: 3, place: 4, team: null, stats: { finishTimeMs: 95000 } },
      ],
      winners: [0],
      timeline: [
        { f: 100, kind: 'lead', by: 1, on: 0, n: null },
        { f: 800, kind: 'lead', by: 0, on: 1, n: null },
        { f: 1000, kind: 'finish', by: 0, on: null, n: 1 },
      ],
    }),
    { frame: 1000, matchId: 'match-a', actorLabel },
  );
  assert.deepEqual(
    m1.map((u) => [u.id, u.seat, u.actorLabel, u.tier]),
    [
      ['photo-finish', 0, 'Jo', 'night'],
      ['comeback-kid', 0, 'Jo', 'night'],
      ['full-couch', null, null, 'milestone'],
    ],
  );
  assert.equal(Object.isFrozen(m1), true);
  assert.equal(Object.isFrozen(m1[0]), true);

  // Duplicate matchId is idempotent and does NOT increment win streak.
  assert.deepEqual(
    plugin.evaluateResult(makeResult({ winners: [0] }), { frame: 1000, matchId: 'match-a', actorLabel }),
    [],
  );

  // Match 2: Seat 0 wins again with timeMs margin = 251ms (not photo-finish), led entire 2nd half (not comeback),
  // 4 players again (full-couch already unlocked 'ever').
  const m2 = plugin.evaluateResult(
    makeResult({
      players: [
        { port: 0, place: 1, team: null, stats: { timeMs: 60000 } },
        { port: 1, place: 2, team: null, stats: { timeMs: 60251 } },
        { port: 2, place: 3, team: null, stats: { timeMs: 62000 } },
        { port: 3, place: 4, team: null, stats: { timeMs: 64000 } },
      ],
      winners: [0],
      timeline: [
        { f: 100, kind: 'lead', by: 1, on: 0, n: null },
        { f: 400, kind: 'lead', by: 0, on: 1, n: null },
        { f: 1000, kind: 'finish', by: 0, on: null, n: 1 },
      ],
    }),
    { frame: 2000, matchId: 'match-b', actorLabel },
  );
  assert.deepEqual(m2, []);

  // Match 3: Seat 0 wins 3rd consecutive match + timeMs margin 120ms -> photo-finish + three-peat!
  const m3 = plugin.evaluateResult(
    makeResult({
      players: [
        { port: 0, place: 1, team: null, stats: { timeMs: 55000 } },
        { port: 1, place: 2, team: null, stats: { timeMs: 55120 } },
      ],
      winners: [0],
    }),
    { frame: 3000, matchId: 'match-c', actorLabel },
  );
  assert.deepEqual(
    m3.map((u) => [u.id, u.seat, u.actorLabel]),
    [
      ['photo-finish', 0, 'Jo'],
      ['three-peat', 0, 'Jo'],
    ],
  );

  // Match 4: Seat 0 wins 4th in a row -> three-peat is oncePer: 'session', so does NOT re-unlock.
  const m4 = plugin.evaluateResult(makeResult({ winners: [0] }), {
    frame: 4000,
    matchId: 'match-d',
    actorLabel,
  });
  assert.deepEqual(m4, []);

  // Fresh plugin sharing the same store does NOT re-unlock full-couch (oncePer: 'ever').
  const fresh = createCasualAchievementsPlugin({ store });
  const m5 = fresh.evaluateResult(
    makeResult({
      players: [
        { port: 0, place: 1, team: null, stats: {} },
        { port: 1, place: 2, team: null, stats: {} },
        { port: 2, place: 3, team: null, stats: {} },
        { port: 3, place: 4, team: null, stats: {} },
      ],
      winners: [1],
    }),
    { frame: 500, matchId: 'match-e' },
  );
  assert.deepEqual(m5, []);

  // 3 humans + 1 bot does NOT unlock full-couch even on an empty store.
  const botCheck = createCasualAchievementsPlugin();
  const m6 = botCheck.evaluateResult(
    makeResult({
      players: [
        { port: 0, place: 1, team: null, stats: {} },
        { port: 1, place: 2, team: null, stats: {} },
        { port: 2, place: 3, team: null, stats: {} },
        { port: 3, place: 4, team: null, stats: { cpu: 1 } },
      ],
      winners: [0],
    }),
    { frame: 600, matchId: 'match-f' },
  );
  assert.deepEqual(m6, []);
});

test('LLP 0001 D5: history replay updates state and dedupe without emitting live effects or onUnlock', () => {
  const notifiedHistoryOnly: AchievementUnlock[] = [];
  const storeHistoryOnly = createMemoryStore();
  const example = {
    game: 'arena-clash',
    labels: ['Jo', 'Sam', 'Alex', 'Kai'],
    messages: [
      // Index 0..1: Seat 0 gets 2 kills (1st unlocks first-strike).
      { seq: 1, frame: 100, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      { seq: 2, frame: 200, roundStart: 10, event: { kind: 'kill', by: 0, on: 2, n: null } },
      // Index 2: Seat 0 gets 3rd kill (unlocks on-a-heater).
      { seq: 3, frame: 300, roundStart: 10, event: { kind: 'kill', by: 0, on: 3, n: null } },
      // Index 3: Seat 0 gets 4th kill in same round (already unlocked heater & first-strike).
      { seq: 4, frame: 400, roundStart: 10, event: { kind: 'kill', by: 0, on: 1, n: null } },
      // Index 4: New round, Seat 1 gets 1st kill -> first-strike live!
      { seq: 5, frame: 900, roundStart: 800, event: { kind: 'kill', by: 1, on: 0, n: null } },
    ],
  };

  // Full history replay: zero live requests, zero unlocks, zero store writes.
  const pHistory = createCasualAchievementsPlugin({
    store: storeHistoryOnly,
    onUnlock: (u) => notifiedHistoryOnly.push(u),
  });
  const historyRun = playPlugin(pHistory, example, 'history');
  assert.equal(historyRun.stats.faults, 0);
  assert.deepEqual(historyRun.requests, []);
  assert.deepEqual(pHistory.unlocks(), []);
  assert.deepEqual(notifiedHistoryOnly, []);
  assert.deepEqual(storeHistoryOnly.recorded, []);

  // Prefix of 2 history messages: first-strike consumed silently; 3rd kill live unlocks on-a-heater;
  // new round live unlocks first-strike for Seat 1.
  const pPrefix2 = createCasualAchievementsPlugin();
  const prefix2 = playPlugin(pPrefix2, example, 2);
  assert.equal(prefix2.stats.faults, 0);
  assert.deepEqual(
    pPrefix2.unlocks().map((u) => [u.id, u.seat, u.frame]),
    [
      ['on-a-heater', 0, 300],
      ['first-strike', 1, 900],
    ],
  );
  assert.deepEqual(
    prefix2.requests.filter((r) => r.type === 'banner').map((r) => r.request.frame),
    [300, 900],
  );

  // Prefix of 3 history messages: both first-strike and on-a-heater consumed in history;
  // 4th kill live stays completely silent; only new round live unlocks first-strike!
  const pPrefix3 = createCasualAchievementsPlugin();
  const prefix3 = playPlugin(pPrefix3, example, 3);
  assert.equal(prefix3.stats.faults, 0);
  assert.deepEqual(
    pPrefix3.unlocks().map((u) => [u.id, u.seat, u.frame]),
    [['first-strike', 1, 900]],
  );
  assert.deepEqual(
    prefix3.requests.filter((r) => r.type === 'banner').map((r) => r.request.frame),
    [900],
  );
});

test('port 0 with missing label, duplicate seq, simultaneous multi-rule unlock, and direct bus integration', () => {
  const banners: string[] = [];
  const sounds: string[] = [];
  const haptics: string[] = [];
  const clipMarks: string[] = [];
  const notified: AchievementUnlock[] = [];

  const customMilestone: AchievementRule = {
    id: 'instant-opener',
    name: 'Instant Opener',
    summary: 'Scored on the very first confirmed moment.',
    tier: 'milestone',
    scope: { kind: 'all' },
    sound: 'fanfare',
    haptic: 'heavy',
    clipMark: false,
    oncePer: 'match',
    onMoment(moment, state) {
      if (state.momentCount === 1 && moment.by !== null) {
        return { seat: moment.by, actorLabel: moment.byLabel };
      }
      return null;
    },
  };

  const plugin = createCasualAchievementsPlugin({
    extraRules: [customMilestone],
    onUnlock: (u) => notified.push(u),
  });

  const bus = createMomentPlugins({
    matchId: 'direct-1',
    game: 'arena-clash',
    actorLabel: () => null, // Missing label even for valid port 0!
    onBanner: (r) => banners.push(r.text),
    onSound: (r) => sounds.push(r.cue),
    onHaptic: (r) => haptics.push(r.kind),
    onClipMark: (r) => clipMarks.push(r.text),
  });
  bus.register(plugin);

  // Seq 1: triggers BOTH first-strike (night) AND instant-opener (milestone) on port 0.
  bus.receive({ seq: 1, frame: 50, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: null } });
  // Duplicate seq 1 ignored cleanly.
  bus.receive({ seq: 1, frame: 50, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: null } });
  // Unknown actor kill ignored safely.
  bus.receive({ seq: 2, frame: 80, roundStart: 0, event: { kind: 'kill', by: null, on: 0, n: null } });

  assert.equal(bus.stats().faults, 0);
  // Milestone outranks night as primary cue; at most 1 call per effect kind; clipMark: false respected.
  assert.deepEqual(banners, ['Player 1 unlocked Instant Opener (+1 more)!']);
  assert.deepEqual(sounds, ['fanfare']);
  assert.deepEqual(haptics, ['heavy']);
  assert.deepEqual(clipMarks, []);

  // BOTH unlocks are reported via onUnlock and unlocks(), with seat: 0 and actorLabel: null.
  assert.deepEqual(
    notified.map((u) => [u.id, u.seat, u.actorLabel, u.tier]),
    [
      ['first-strike', 0, null, 'night'],
      ['instant-opener', 0, null, 'milestone'],
    ],
  );
  assert.deepEqual(plugin.unlocks(), notified);

  // reset() clears session/recorded unlocks cleanly.
  plugin.reset();
  assert.deepEqual(plugin.unlocks(), []);

  bus.close();
});

test('scope filtering supports genre and games scopes on live moments and settled results', () => {
  const racingGame = Object.entries(GAME_GENRE_MAP).find(([, genre]) => genre === 'racing')?.[0];
  const shooterGame = Object.entries(GAME_GENRE_MAP).find(([, genre]) => genre === 'shooter')?.[0];
  assert.ok(racingGame && shooterGame);

  const racingOnlyRule: AchievementRule = {
    id: 'track-opener',
    name: 'Track Opener',
    summary: 'First lead change in a racing game.',
    tier: 'night',
    scope: { kind: 'genre', genres: ['racing'] },
    oncePer: 'round',
    onMoment(moment) {
      return moment.kind === 'lead' && moment.by !== null ? { seat: moment.by } : null;
    },
    onResult(result) {
      return result.winners.length ? { seat: result.winners[0]! } : null;
    },
  };

  const gameSpecificRule: AchievementRule = {
    id: 'synth-only',
    name: 'Synth Only',
    summary: 'Matches only one synthetic game slug.',
    tier: 'night',
    scope: { kind: 'games', games: ['rally-sprint'] },
    oncePer: 'match',
    onMoment(moment) {
      return moment.kind === 'pop' && moment.by !== null ? { seat: moment.by } : null;
    },
  };

  // Non-matching genre stays silent.
  const pShooter = createCasualAchievementsPlugin({ rules: [racingOnlyRule] });
  playPlugin(pShooter, {
    game: shooterGame,
    messages: [{ seq: 1, frame: 100, roundStart: 0, event: { kind: 'lead', by: 0, on: 1, n: null } }],
  });
  assert.deepEqual(pShooter.unlocks(), []);
  assert.deepEqual(pShooter.evaluateResult(makeResult({ game: shooterGame })), []);

  // Matching genre unlocks on both live moment and settled result.
  const pRacing = createCasualAchievementsPlugin({ rules: [racingOnlyRule] });
  playPlugin(pRacing, {
    game: racingGame,
    messages: [{ seq: 1, frame: 100, roundStart: 0, event: { kind: 'lead', by: 0, on: 1, n: null } }],
  });
  assert.deepEqual(pRacing.unlocks().map((u) => u.id), ['track-opener']);
  const resUnlocks = pRacing.evaluateResult(makeResult({ game: racingGame }), { matchId: 'r-1' });
  assert.deepEqual(resUnlocks.map((u) => u.id), ['track-opener']);

  // Specific games scope filters by slug.
  const pSynth = createCasualAchievementsPlugin({ rules: [gameSpecificRule] });
  playPlugin(pSynth, {
    game: 'other-game',
    messages: [{ seq: 1, frame: 50, roundStart: 0, event: { kind: 'pop', by: 0, on: null, n: 1 } }],
  });
  assert.deepEqual(pSynth.unlocks(), []);
  playPlugin(pSynth, {
    game: 'rally-sprint',
    messages: [{ seq: 1, frame: 50, roundStart: 0, event: { kind: 'pop', by: 0, on: null, n: 1 } }],
  });
  assert.deepEqual(pSynth.unlocks().map((u) => u.id), ['synth-only']);
});

test('LLP 0001 D6: determinism across two fresh runs and fault isolation when store or onUnlock throws', () => {
  const fixture = {
    game: 'arena-clash',
    labels: ['Jo', 'Sam', 'Alex', 'Kai'],
    messages: [
      { seq: 1, frame: 100, roundStart: 0, event: { kind: 'kill', by: 0, on: 1, n: null } },
      { seq: 2, frame: 200, roundStart: 0, event: { kind: 'kill', by: 0, on: 2, n: null } },
      { seq: 3, frame: 300, roundStart: 0, event: { kind: 'kill', by: 0, on: 3, n: null } },
      { seq: 4, frame: 400, roundStart: 0, event: { kind: 'ace', by: 1, on: 0, n: null } },
      { seq: 5, frame: 600, roundStart: 500, event: { kind: 'lead', by: 2, on: 0, n: null } },
    ],
  };

  function runFresh() {
    const plugin = createCasualAchievementsPlugin();
    const res = playPlugin(plugin, fixture);
    const settled = plugin.evaluateResult(
      makeResult({
        game: 'arena-clash',
        players: [
          { port: 0, place: 1, team: null, stats: { finishTimeMs: 42000 } },
          { port: 1, place: 2, team: null, stats: { finishTimeMs: 42100 } },
          { port: 2, place: 3, team: null, stats: { finishTimeMs: 44000 } },
          { port: 3, place: 4, team: null, stats: { finishTimeMs: 45000 } },
        ],
        winners: [0],
      }),
      { frame: 900, matchId: 'det-1', actorLabel: (p) => fixture.labels[p] ?? null },
    );
    return {
      requests: res.requests,
      requestCounts: res.requestCounts,
      stats: res.stats,
      unlocks: plugin.unlocks(),
      settled,
    };
  }

  assert.deepEqual(runFresh(), runFresh());

  // Fault isolation: throwing store + throwing onUnlock must NOT cause bus faults or retire the plugin.
  const brokenStore: AchievementStore = {
    hasUnlocked() {
      throw new Error('storage read failed');
    },
    recordUnlock() {
      throw new Error('storage write failed');
    },
  };
  let callbackAttempts = 0;
  const resilient = createCasualAchievementsPlugin({
    store: brokenStore,
    onUnlock() {
      callbackAttempts++;
      throw new Error('observer boom');
    },
  });

  const faultRun = playPlugin(resilient, fixture);
  assert.equal(faultRun.stats.faults, 0);
  assert.equal(faultRun.stats.plugins, 1);
  assert.equal(callbackAttempts, 4);
  assert.equal(resilient.unlocks().length, 4);

  const settledAfterFaults = resilient.evaluateResult(
    makeResult({
      players: [
        { port: 0, place: 1, team: null, stats: {} },
        { port: 1, place: 2, team: null, stats: {} },
        { port: 2, place: 3, team: null, stats: {} },
        { port: 3, place: 4, team: null, stats: {} },
      ],
      winners: [0],
    }),
    { frame: 1000, matchId: 'fault-res' },
  );
  assert.deepEqual(settledAfterFaults.map((u) => u.id), ['full-couch']);
  assert.equal(callbackAttempts, 5);
});

test('evaluateResult preserves observable winners insertion order in sessionState.winStreaks', () => {
  const observedOrders: number[][] = [];
  const orderRule: AchievementRule = {
    id: 'streak-order-probe',
    name: 'Order Probe',
    summary: 'Observes winStreaks key insertion order.',
    tier: 'night',
    scope: { kind: 'all' },
    oncePer: 'match',
    onResult(_result, session) {
      observedOrders.push(Array.from(session.winStreaks.keys()));
      return null;
    },
  };
  const plugin = createCasualAchievementsPlugin({ extraRules: [orderRule] });
  plugin.evaluateResult(
    makeResult({
      players: [
        { port: 3, place: 1, team: 1, stats: {} },
        { port: 1, place: 1, team: 1, stats: {} },
      ],
      winners: [3, 1, 3],
    }),
    { frame: 500, matchId: 'order-1' },
  );
  assert.deepEqual(observedOrders, [[3, 1]]);
});
