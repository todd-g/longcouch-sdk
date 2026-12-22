# Long Couch SDK

Build a room where players can change games, keep talking, hand a controller to a bot and celebrate a confirmed lead change. The host chooses its emulator. This repository has no Rust build, Wasm binary or runtime dependency on Long Couch 64.

**Local alpha.** Install `@longcouch/sdk` from source or a local tarball while registry publishing is disabled. A multiplayer app still needs its own transport, signaling, membership, consent UI, game readers, display and storage.

## Contributing with coding agents

We welcome agent-written and co-authored contributions. You can ask an agent to reproduce a bug, write the patch and run the checks. As the submitter, review the diff, verify the evidence and be ready to explain the result.

We use **[Linked Literate Programming (LLP)](docs/llp/0000-sdk.explainer.md)**. A source comment like `@ref LLP 0001#d1` points to a numbered decision that explains why the code works this way. Give your agent [the repository instructions](AGENTS.md) and [the testing guide](docs/gameplay.md). Include the commands it ran, what they proved and anything it could not test in your [pull request](CONTRIBUTING.md).

## Run the first example

Clone the repository or unpack the source. Use Node 22.23.4 and npm 10 from the root.

```sh
npm ci --ignore-scripts
npm run verify
```

The [example](examples/lead-change.mjs) feeds a predicted pass to a reader. A correction erases it. The plugin sees the next confirmed pass and asks for one banner. The test runs with synthetic data and no browser, credentials, game file or camera.

| Start here | What you'll build |
| --- | --- |
| [First plugin](docs/plugins.md) | Announce the first pass in a round, once |
| [First bot](docs/bots.md) | Steer toward the center and recover from a missed deadline |
| [Gameplay harness](docs/gameplay.md) | Test both against two real emulator instances |
| [Hosting a room](docs/host.md) | Connect seats, calls, events and effects to your own app |
| [Contributing](CONTRIBUTING.md) | Choose a test, reproduce a failure and submit a change |

## Use the SDK in another project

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

Copy [first-pass.mjs](examples/first-pass.mjs) beside this snippet. Expect “Player 2 takes the lead”. For a machine, install the separate **Long Couch 64** package or provide another adapter. You can develop plugins, calls, readers and bot policies independently.

[GPL v3 license text](LICENSE)
