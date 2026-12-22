# Contributing to the SDK

Start with a small test you can share. A plugin needs a few ordered events. A bot needs a bounded observation and a controller expectation. A reader needs a supported game revision and a reproducible transition. For changes to emulated instructions, devices or rendering, follow the [Long Couch 64 contribution guide](https://github.com/todd-g/longcouch-64/blob/main/CONTRIBUTING.md).

1. Fork and clone the SDK. Create a branch such as `git switch -c plugin/first-pass`. Run `npm ci --ignore-scripts` and `npm run verify` to establish a baseline.
2. Follow [the plugin guide](docs/plugins.md) or [the bot guide](docs/bots.md). Copy the example and its test, give them new names and update imports. Use a descriptive ID and explain when the feature should stay silent.
3. Run `npm test` after edits. It rebuilds the package. For fast iterations on examples alone run `node --test examples/*.test.mjs`. Include a failure case, reset or reassignment and replay. Run [the gameplay test](docs/gameplay.md) for machine-facing changes.
4. Before opening a pull request run `npm run verify`. Report the exact commands, OS, Node version and results. Distinguish synthetic inputs, an emulated race, live devices and anything untested.
5. Include the expected player-visible behavior, a minimal reproduction, the reason for the change and how it handles slow or missing inputs. For protocol changes, document how older peers behave. Request a maintainer review before inclusion in a host's catalog.

Use original fixtures. Do not post ROMs, firmware, saves, game screenshots, real call media, account data, credentials or private logs. Credit and document any third-party material. Report sensitive issues privately when a private channel is available. A plugin contribution does not grant it access to hosted rooms.

## Working with an agent

Agent-written code and co-authorship are welcome. The same review and evidence apply to every submission. The person opening the PR owns the change, its provenance and follow-up. Read the diff, check the test output and make sure you can explain any new dependency or behavior. Keep private inputs out of external tools.

Give your agent [AGENTS.md](AGENTS.md) and the relevant [LLP decision](docs/llp/0000-sdk.explainer.md). Ask it to reproduce the issue, show why the control catches the bug, then rerun the focused test and `npm run verify`. For documentation alone, check links, examples and `npm run check:llp`. Update the decision alongside behavior changes. The checker validates source references. Reviewers still check whether the explanation is true.

Report command, environment, expected result and observation. Separate a simulated delay from a live connection and a fixture from gameplay. If a device, dependency or permission is missing, list the skipped check and what remains uncertain. A generated description of a run is never a test result.
