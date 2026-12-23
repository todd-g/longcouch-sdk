# Host a room

A room owns participants and the call. A match owns the machine, game reader, input history, bots and plugin instances. End a match by closing its resources and retiring its generation. Leave the call running if the same group starts a new game.

| Package import | Host responsibilities |
| --- | --- |
| `@longcouch/sdk/netplay` | Authenticate peers, agree on build and content, send and validate ordered rows, track acknowledgments and handle resync. |
| `@longcouch/sdk/calls` | Supply video elements, ordered signaling, ICE servers and a local join or leave control. |
| `@longcouch/sdk/events` | Choose a trusted read-only game reader and advance a contiguous confirmed cursor. |
| `@longcouch/sdk/plugins` | Register reviewed plugins, check consent and implement only the effects the host supports. |
| `@longcouch/sdk/bots` | Assign a controller, supply a limited observation and record each accepted decision. |

**Seats.** Lobby and call seats are numbered 1–4. Controller slots and event actor ports start at 0. Convert once at the boundary. A host can submit complete ordered pads or use bounded prediction with an adapter that supports it. Never let an unresolved gap age out of rollback history. Stop, wait or request a confirmed checkpoint and following rows. The pacing budget and the rollback window are different limits.

**Calls.** Pair calls use `createCall`. For a group, create a map of remote video elements with a container for each video and use `createGroupCall`. Supply a muted local preview. Wire the returned object to your room's own authorized signaling channel.

```js
import { createGroupCall } from '@longcouch/sdk/calls';

export function startCall(room, localVideo, remoteVideos, render) {
  localVideo.muted = true;
  const call = createGroupCall({
    seat: room.seat, localVideo, remoteVideos, iceServers: room.iceServers,
    send: (seat, payload) => room.sendTo(seat, payload),
    onState: render,
  });
  call.setPeers(room.seats);
  return call;
}
```

The room object above is application code. Route each incoming signal to `call.receive(fromSeat, payload)` and call `setPeers` whenever the roster changes. Call `join` only from a local user action. Use `play` if playback is blocked, `mute(true)` to mute, `leave` to stop sharing and `close` when the room ends. Test permission denial, device removal and a peer leaving mid-call. Unit tests use simulated media.

**Events.** [The integrated example](../examples/race.mjs) demonstrates `confirmedReader` with Long Couch 64. See [how LC64 corrects late inputs](https://github.com/todd-g/longcouch-64/blob/main/NETPLAY.md#3-make-correcting-a-turn-affordable) for the emulator side of replay. Feed every boundary into the journal, including replay. Only call `confirm` through a contiguous settled frame. Four polls can wait for confirmation. Pause or resync before exceeding that history. Carry the reader checkpoint along with any machine handoff. Rebuild plugins silently with historical delivery. Keep external writes and media permissions in the host.

**Frame metadata.** The optional third argument to `deliverFrames` receives the first frame and exclusive end of each batch. Return an object containing any host-specific events in that range. Keep it deterministic and retain events for retries. The SDK owns the message type, range and rows.

**Input history & rejoin.** `inputHistory().release(consumed, peers)` retains unsent rows for connected peers, even under backpressure. Disconnected seats do not pin history. Calling `deliverFrames` with a cursor behind `history.first` throws.

1. Choose a confirmed checkpoint with `checkpointFrame >= history.first`. Keep the returning seat disconnected during transfer. Until import is acknowledged, call `history.release(Math.min(consumed, checkpointFrame), peers)` so the required rows stay available. With several imports use the earliest pending frame.
2. On acknowledgement call `resetSeat(peer, true, signatures)` and set both `peer.reader` and `peer.ackFrame` to `checkpointFrame` in the same turn, before pacing or delivering frames.
3. Resume normal release and delivery. The seat can hold the room until it catches up within the lead budget. On timeout, abandon the transfer and release the hold. Use a fresh checkpoint for the next attempt.

With LC64, export only at a confirmed boundary. The checkpoint alone does not carry pending controller inputs. Preserve and replay the input history for every seat, including any delayed inputs already sent for later frames. Never treat a speculative export as a confirmed resume point.

**Picture sources.** Plugins can request `video` or `face`. The host decides whether the surface accepts that source and whether the participant has opted in. Keep tracking, processing and camera data inside the host.
