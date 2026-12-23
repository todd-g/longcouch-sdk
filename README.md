# Long Couch SDK

**A standard layer for modern multiplayer features in retro games.** Add voice and video chat, highlight markers, bots and plugins to a browser-based room. Use [Long Couch 64](https://github.com/todd-g/longcouch-64) or your own emulator.

## What you can add

- **Voice and video chat.** Keep the call going between games. [Adaptive video](sdk/play/camera.mjs) adjusts bitrate, resolution and frame rate for each connection.
- **Highlight clips.** Use `clipMark` to flag a confirmed pass or win for a highlight reel. Your app handles consent, recording and storage.
- **Game events.** Turn game state into [confirmed moments](sdk/room/confirmed.mts). A late input can erase a predicted pass before anyone sees a false announcement.
- **[Plugins](docs/plugins.md).** Request banners, on-screen cards, sounds and controller vibration. Rebuild plugin state after a reconnect without repeating old effects.
- **[Bots](docs/bots.md).** Fill an empty seat with a [worker](sdk/bots/example-worker.mts). Record the accepted input so replay never needs a second decision.
- **Netplay.** Track [input delivery](sdk/play/seats.mjs) for each guest and [adjust pacing](sdk/play/lobby.mjs) for latency and jitter.

## Why a shared layer?

- **Build once across games.** Two racing games can store standings differently. Give each one a reader that emits a `lead` event, and both can use the same [first-pass plugin](examples/first-pass.mjs).
- **Keep the room together.** Players and calls belong to the room. Each match gets fresh game state, input history, bots and plugins.
- **Leave room for gameplay.** On a slower phone, the SDK can reduce camera work when game ticks slow down or the device struggles to keep up with clip recording.

## Try the SDK

**Alpha.** Install `@longcouch/sdk` from source or a local archive. Registry publishing is disabled.

Use Node 22.23.4 and npm 10. No emulator, Rust build, camera or game file required.

Skip the first two commands if you are already in the repository.

```sh
git clone https://github.com/todd-g/longcouch-sdk.git
cd longcouch-sdk
npm ci --ignore-scripts
npm run verify
```

- **Run the [event demo](examples/lead-change.mjs)** with `npm run demo`. A correction cancels Player 2’s pass. Only “Player 3 takes the lead” appears.
- **Run the [two-machine race](docs/gameplay.md)** with Long Couch 64. After three late inputs and one correction, both machines finish with identical RAM. The plugin announces one lead change at tick 24.

## Use the SDK in another project

1. Run `npm pack` in this repository.
2. In a neighboring app, run `npm install ../longcouch-sdk/longcouch-sdk-0.1.0-alpha.1.tgz`.
3. Copy [first-pass.mjs](examples/first-pass.mjs) beside the following example and run it as an ES module.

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

Expected output is `Player 2 takes the lead`.

For a live game, follow the [host guide](docs/host.md) with the [Long Couch 64 JavaScript adapter](https://github.com/todd-g/longcouch-64/blob/main/docs/install.md#javascript-without-a-rust-toolchain) or your own adapter. Your app supplies the network transport, signaling, membership, game readers and user interface.

## Contributing with coding agents

Agent-written and co-authored contributions are welcome.

- Start with [AGENTS.md](AGENTS.md) and the relevant [Linked Literate Programming decision](docs/llp/0000-sdk.explainer.md).
- Reproduce the issue, review the diff and run the [relevant tests](docs/gameplay.md).
- Include commands, results and untested cases in your [pull request](CONTRIBUTING.md). Be ready to explain the change.

[GPL v3 license](LICENSE) · [Security](SECURITY.md)
