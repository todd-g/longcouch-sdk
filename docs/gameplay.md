# Test a complete play sequence

## Fast loop without an emulator

After `npm ci --ignore-scripts` and `npm run build`, run `npm run demo` to simulate a corrected pass. Run `node --test examples/*.test.mjs` for the sample plugins and bots. When editing SDK source, rebuild before running examples because examples import compiled public entry points. `npm test` does that automatically.

## Exercise the actual game

Clone [Long Couch 64](https://github.com/todd-g/longcouch-64) beside this SDK so the two directories are named `longcouch-64` and `longcouch-sdk`. The emulator requires Rust 1.88 with wasm32-unknown-unknown and Zig 0.14.1. Both use Node 22.23.4. Run from the SDK root.

```sh
(cd ../longcouch-64 && npm ci --ignore-scripts && npm test)
npm ci --ignore-scripts
npm run test:core -- ../longcouch-64
```

The last command rebuilds the SDK. It packs both projects into a fresh temporary directory and installs the two archives offline. It takes the test cartridge from the emulator's compiled four-seat guest. No private game files, service, network simulation server or camera are involved. If you change the core or guest, rerun `npm test` in the emulator checkout before trying again.

**Expected run**

```text
32 ticks · 19 bot inputs · 1 correction · equal RAM · Player 2 takes the lead at tick 24
```

[The scenario](../examples/race.mjs) runs two Wasm instances. Player one accelerates and coasts. A bot takes controller slot 1 at source frame 13. The host reads that driver's lateral position and sends only the normalized offset to the bot. The second machine receives frames 13–15 late. The adapter's two-tick delay leaves one tick to replay.

The guest feeds a read-only standings reader on every boundary, including replay. The reader polls every eight ticks. When the missing inputs arrive, the journal replaces the affected poll. Only the settled lead change reaches the first-pass plugin. The test compares each recovered checksum, every byte of final RAM, recorded bot pads, rollback count and the emitted banner.

## Diagnose a failure

| Symptom | Check first |
| --- | --- |
| Missing Wasm or four.elf | Build and test the emulator checkout at the path you passed. |
| No rollback | Check whether the late pad actually differs from the predicted pad and whether it arrived after the configured delay. |
| Different RAM | Compare source and applied frame numbers, the first unequal confirmed checksum, controller ordering and settings. Run the emulator's standalone late-input test. |
| Duplicate or absent banner | Log the reader's poll frame, roundStart, sequence and confirmed cursor. Replay those synthetic messages in the plugin kit. |
| Bot falls back | Inspect the schema, view, assignment generation, deadline and axis limits. Compare the exported tape. |

For a new scenario, change one input or timing condition and include a control run. Report the first differing frame. Keep the fixture's fixed addresses local to that program. A reader for another game should first verify its supported revision. These tests measure agreement under scripted delivery. They cannot establish real network latency, browser audio quality or physical controller behavior.
