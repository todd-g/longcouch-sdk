# Write a first-pass plugin

A reader interprets the game. A plugin responds to a confirmed event. The host decides whether to show a banner, save a clip or perform another requested action. The plugin API passes no game memory, camera tracks or account tokens. Run only code you trust. The bus executes handlers in-process.

## Start from a passing test

From the SDK root run the following once.

```sh
npm ci --ignore-scripts
npm run build
node --test examples/first-pass.test.mjs
```

Open [the plugin](../examples/first-pass.mjs) and [its test](../examples/first-pass.test.mjs). The imported factory returns a fresh instance. Its single flag belongs to that instance. The bus resets it on a new `roundStart` and ignores duplicate sequence numbers.

Try changing the banner text. Run the test again and inspect the expected and observed requests. Update the expectation once the behavior is intentional. For a new plugin copy both files, change the test import, choose a stable ID and make `meta.id` match it. Choose a game, genre or all-games scope in [the manifest](../sdk/extensions/manifest.mts). A host selects applicable plugins before calling `register`.

## How to handle a moment

1. Filter on `moment.kind`. Preserve unknown actors. Port 0 is a real player, while `null` means unknown. A label can be missing even for a known port.
2. Use `moment.frame` for time. Keep state in the factory, reset round state in `onRoundStart` and update it even when the delivery is history. Replaying history rebuilds the plugin's knowledge with transient actions suppressed.
3. Call `ctx.banner`, `clipMark`, `sound`, `haptic(kind, seat?)` or `card` synchronously during the handler. An action can be declined. A standing picture request belongs on `pictures` at registration. The SDK describes requests. Your host supplies the media and checks permissions.
4. Return promptly. Avoid I/O, clocks, randomness, global state, timers and promises. A throw retires that plugin. Never depend on effects running during replay or on another plugin's registration order.

## Built-in moment plugins

Besides [the first-pass example](../examples/first-pass.mjs), `@longcouch/sdk/plugins` includes ready-made plugins that show how confirmed moments power modern features across games:

- **Moment Haptics** ([`createMomentHapticsPlugin`](../sdk/extensions/moment-haptics.mts)): piggybacks seat-targeted `dual-rumble` cues onto standard confirmed moments (`by` vs. `on`) and honors optional `haptic` hints attached to a moment's event payload (`haptic: 'ko'`, `{ kind: 'tap', target: 0 }`, or `haptic: false` to opt out).
- **Casual Achievements (beta)** ([`createCasualAchievementsPlugin`](../sdk/extensions/achievements.mts)): tracks rollback-safe round awards from live moments and match awards from settled `MatchResult`s, requesting a banner, sound, seat-targeted haptic and `clipMark` on each live unlock.
- **Streak Announcer** ([`createStreakAnnouncerPlugin`](../sdk/extensions/streak-announcer.mts)): calls out streaks, comebacks and rivalries with banners, chimes, haptics and clip marks.

## Exercise more than the happy path

[playPlugin](../sdk/extensions/kit.mts) runs the same bus used by the host. Give it a new instance, a game, labels and ordered messages. Its third argument can be `'history'` or a count of initial historical messages. Assert the request payloads, frames, request counts and zero faults. Compare two fresh runs. Timing samples vary, so exclude `micros` from equality checks.

Test unknown kinds, a missing actor and label, duplicate sequence numbers, a new round and a history-to-live transition. The example's first pass is in history, so the next live pass must stay quiet until the next round.

For a real integration use [the race](gameplay.md). Replace the factory registered in [race.mjs](../examples/race.mjs), then assert the new request and when it appears. A unit fixture verifies your plugin rules. Only a game run verifies the reader actually emits the event.

A contribution should include the factory, manifest, tests and an explanation of player-visible behavior. See [the contribution checklist](../CONTRIBUTING.md).
