# Build a steering bot

Start with [steer.mjs](../examples/steer.mjs) and [the tests](../examples/steer.test.mjs). The example steers toward center. A positive offset means the car is right of center, so an offset of 0.5 produces a stick value of −40. Missing information releases the pad.

```sh
npm ci --ignore-scripts
npm run build
node --test examples/steer.test.mjs
```

## Change the policy

Change the steering multiplier from 80 to 60. The half-width example should now return −30. Update the expectation and test both signs, the exact center, a missing observation and a value large enough to clamp. The policy should depend only on the supplied observation and controls.

For a new game, specify a versioned observation schema, units, sign convention and unknown values. The trusted host builds a small view of what that seat is allowed to know. The example accepts `race.offset.v1` with `view: 'player'` and a single field `lateralOffset`. Use plain bounded data. Do not pass memory, typed arrays, browser objects, media or hidden opponents' state. [The protocol](../sdk/bots/protocol.mts) validates shape and size. The host is responsible for the meaning of each field.

## Connect a seat

1. Create a provider from `@longcouch/sdk/bots` and call `assignSeat` with a zero-based controller slot, endpoint, schema and view. Assign a single authority to each bot seat.
2. For each decision call `dispatch` with the observation, source frame and target frame. Check its return value. Only one decision can be outstanding per seat.
3. Return a `bot.input` reply carrying the supplied version, seat, generation and target frame. Output only a pad with integer `buttons`, `lx`, `ly`, `cx` and `cy`. Honor the active button mask and axis limits. A newly assigned seat has a different generation.
4. Call `collect` at the target deadline. The provider can return neutral input for missing, invalid or late replies. Never wait indefinitely for a worker. Record and distribute the accepted pad.
5. Export the tape before closing the provider. On replay reuse the accepted input, including neutral fallbacks. The example proves that collecting the same frame again never asks the policy for another decision.

The example uses a synchronous in-memory endpoint and a fake clock. A real worker needs lead time. See [the worker](../sdk/bots/example-worker.mts), [lane pilot](../sdk/bots/lane-pilot.mts) and [fault tests](../sdk/bots/provider-faults.test.mts). Workers separate scheduling and failures. They do not make untrusted code safe.

Run [the gameplay harness](gameplay.md) to see the policy control the second seat. Submit the schema, policy, deadline behavior, replay test and a short comparison against a neutral controller. Label any synthetic observations. Keep private recordings and trained weights with uncertain provenance out of pull requests.
