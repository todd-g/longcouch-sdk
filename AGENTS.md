# Working on Long Couch SDK

1. Start at [LLP 0000](docs/llp/0000-sdk.explainer.md). Read the decision for your change and follow `@ref LLP` comments. Use original fixtures. Keep private games, memory, media, tokens and personal data out of commits, prompts and reports.
2. Reproduce the failure before changing code. For plugins test duplicate, missing and historical events through a round reset. For bots test late replies and reassignment, then replay the accepted pads. For host changes cover refusal, disconnect and fallback. Review code before loading extensions.
3. Run `npm test` after SDK edits and `npm run verify` before submission. For machine-facing work run [the gameplay harness](docs/gameplay.md) with a sibling Long Couch 64 checkout. A synthetic plugin test cannot establish that a game reader emits that event. A local race cannot establish live call quality.
4. Update relevant LLP decisions and tests together. Review the diff, then give the contributor the commands, actual outcomes, failures, skips and remaining risks. See [contributing](CONTRIBUTING.md).
