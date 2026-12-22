# Long Couch SDK

**Long Couch SDK helps you build a multiplayer room in the browser.** Use it with [Long Couch 64](https://github.com/todd-g/longcouch-64) or your own emulator. Choose the parts you need for controller inputs, video calls, game events, plugins and bots.

## Why build a room SDK?

We wanted four friends to open a link, fill an empty seat with a bot and keep talking as they switched games. Someone on an older phone should be able to stay in the race while a friend on a laptop records the finish.

Video chat and clip recording compete with the game for CPU time on every device. Timing matters for another reason, too. When a late steering input changes who crossed the line first, the emulator can replay the race, but it can’t take back an announcement everyone heard.

We built the SDK so developers can solve these problems once across games. The **room** owns the players and the call. Each **match** gets its own emulator, input history, game reader, bots and plugins. Switching games can retire the old match while the conversation continues.

## How the room adapts to each player

- **Adjust video per connection.** The [camera controller](sdk/play/camera.mjs) can lower bitrate, resolution and frame rate for one congested link. The other players can keep a clearer picture. When the host reports sustained slow game ticks or dropped clip frames alongside scheduling delays, the SDK can also reduce local camera work. It raises quality gradually as load falls.
- **Pace delivery for each guest.** The SDK tracks [which inputs each guest has been sent](sdk/play/seats.mjs). It uses round-trip time and brief waits to [estimate how far ahead the host can run](sdk/play/lobby.mjs). A long pause in a background tab doesn’t increase that allowance. The host decides when to wait, replay inputs or send a fresh checkpoint.
- **Give a bot a deadline.** A [worker](sdk/bots/example-worker.mts) gets a limited view of the game and proposes a controller input. If it misses the deadline, the host can use neutral input. The SDK records what the host accepted so replay never needs the bot to make the same decision twice.

## What if a pass gets overturned?

A game reader turns game state into events such as a lead change. The [event journal](sdk/room/confirmed.mts) lets a corrected observation replace a prediction before the host confirms it. Plugins see only confirmed events and can request a banner, sound or clip marker. The host decides which requests to honor and handles media permissions and recording.

If a player rejoins, the host can replay history to rebuild the plugin’s state with effects muted. A [first-pass plugin](examples/first-pass.mjs) remembers that the round’s first pass already happened, so the returning player won’t see a stale banner.

**Try it with two emulators.** In the [gameplay harness](docs/gameplay.md), a bot takes the second controller and three of its inputs arrive late on one machine. After one correction, both copies of Long Couch 64 finish with identical RAM. The plugin announces “Player 2 takes the lead” once, at tick 24. This scripted race checks recovery and event timing. It runs locally without a camera or a live network.

## Run the first example

**Alpha.** `@longcouch/sdk` is available from source or a local tarball. Registry publishing is disabled. The SDK itself needs no Rust build, Wasm binary or emulator.

Clone the repository or unpack the source. Use Node 22.23.4 and npm 10 from the root.

```sh
npm ci --ignore-scripts
npm run verify
```

This runs a [smaller example](examples/lead-change.mjs) with synthetic data. A correction erases Player 2’s predicted pass. The only banner you should see is “Player 3 takes the lead”. Run `npm run demo` to repeat it.

| Start here | What you'll build |
| --- | --- |
| [First plugin](docs/plugins.md) | Announce the first pass in a round, once |
| [First bot](docs/bots.md) | Steer toward the center and recover from a missed deadline |
| [Gameplay harness](docs/gameplay.md) | Test both against two real emulator instances |
| [Hosting a room](docs/host.md) | Connect seats, calls, events and effects to your own app |
| [Contributing](CONTRIBUTING.md) | Choose a test, reproduce a failure and submit a change |

## Use the SDK in another project

Your [host app](docs/host.md) supplies the transport, signaling, membership, consent UI, game readers, display and storage.

Run `npm pack` here. In a neighboring app run `npm install ../longcouch-sdk/longcouch-sdk-0.1.0-alpha.1.tgz`. Import the subpaths you use.

```js
import { createMomentPlugins } from '@longcouch/sdk/plugins';
import firstPass from './first-pass.mjs';

const bus = createMomentPlugins({
  game: 'race', matchId: 'demo',
  onBanner: request => console.log(request.text),
});
bus.register(firstPass());
bus.receive({ seq: 1, frame: 24, roundStart: 8, event: { kind: 'lead', by: 1, on: 0, n: null } });
bus.close();
```

Copy [first-pass.mjs](examples/first-pass.mjs) beside this snippet. Expect “Player 2 takes the lead”. The example works without a game. To connect a real one, follow the [host guide](docs/host.md) with the [Long Couch 64 JavaScript adapter](https://github.com/todd-g/longcouch-64/blob/main/docs/install.md#javascript-without-a-rust-toolchain) or your own adapter.

## Contributing with coding agents

We welcome agent-written and co-authored contributions. You can ask an agent to reproduce a bug, write the patch and run the checks. As the submitter, review the diff, verify the evidence and be ready to explain the result.

We use **[Linked Literate Programming (LLP)](docs/llp/0000-sdk.explainer.md)**. A source comment like `@ref LLP 0001#d1` points to a numbered decision that explains why the code works this way. Give your agent [the repository instructions](AGENTS.md) and [the testing guide](docs/gameplay.md). Include the commands it ran, what they proved and anything it could not test in your [pull request](CONTRIBUTING.md).

[GPL v3 license text](LICENSE)
