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

**Input history & rejoin.** `inputHistory().release(consumed, peers)` retains unsent rows for every peer with `connected: true` so a connected but backpressured peer can drain contiguous rows without blocking faster peers. Disconnected peers (`connected: false`) are excluded from the release watermark so offline seats cannot pin history unboundedly; resuming `deliverFrames` with a cursor behind `history.first` throws `Input cursor behind retained history`. To rejoin a disconnected seat after history has advanced, transfer a confirmed checkpoint at `checkpointFrame >= history.first`, call `resetSeat(peer, true, signatures)` to clear stale pad/timing/comparison state, and set both `peer.reader` and `peer.ackFrame` to `checkpointFrame` after the peer acknowledges the import and before calling `deliverFrames` (or keep full history by not calling `release()` for local late-join). A rejoining seat can still hold the room until it catches up within the lead budget.

With LC64, export only at a confirmed boundary. The checkpoint alone does not carry pending controller inputs. Preserve and replay the input history for every seat, including any delayed inputs already sent for later frames. Never treat a speculative export as a confirmed resume point.

**Picture sources.** Plugins can request `video` or `face`. The host decides whether the surface accepts that source and whether the participant has opted in. Keep tracking, processing and camera data inside the host.
