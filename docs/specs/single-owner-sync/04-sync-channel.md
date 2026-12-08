# 04. Sync channel

Part of the [single-owner sync spec](README.md). This document specifies the one channel that carries state from the server to clients, and the client module that uses it. It replaces `/api/stream`, the `vrcx-headless-*` frames and three client shims.

Row pushes ([05](05-commit-gate.md)) are the reason this comes first. A client that misses a pushed row has no other way to learn of it, so the channel must detect a gap and recover from it.

## 1. Endpoints

| Endpoint | Direction | Carries |
|---|---|---|
| `GET /api/sync` (WebSocket) | server to client only | every message in §2 |
| `POST /api/rpc` | client to server, with reply | reads, user writes, the VRChat proxy. Gains a request id and retries (§10). |
| `POST /api/device/*` | desktop to server, with reply | device events. See [06](06-device-channel.md). |

Requests and replies stay on HTTP. They carry large bodies and need no ordering against the stream.

## 2. Messages

Each frame is one JSON object with a type `t`. Replicated messages carry a sequence number `seq` that rises by one. Schemas: [appendix B](appendix-b-schemas.md).

| `t` | Purpose | Payload | `seq` |
|---|---|---|---|
| `hello` | first frame of a connection | `protocol`, `epoch`, `seq`, `resumed`, `server` | no |
| `vrc` | a VRChat pipeline frame, verbatim | `raw` | yes |
| `observed` | objects the server saw in a REST response | `kind`, `items`, `by` | yes |
| `row` | rows the server committed | `set`, `rows` | yes |
| `changed` | a set changed; re-read it | `set`, `by` | yes |
| `notification` | a pipeline notification the server has already handled | `json` | yes |
| `notice` | a toast for something the server did on the user's behalf ([05](05-commit-gate.md) §7) | `level`, `text` | yes |
| `config` | a settings key changed | `key`, `value`, `removed`, `by` | yes |
| `resync` | the client must rebuild | `reason` | no |
| `hb` | idle heartbeat | `seq` | no |

`by` is the id of the client that caused the message. A client ignores `observed`, `changed` and `config` messages it caused.

## 3. Ordering

- The hub assigns `seq` when a message is published. A client receives messages in `seq` order with no gap, or its connection closes.
- A pipeline frame is published before the server handles it. A `row` is published after its insert returns. So the `row` for an event always follows the `vrc` frame that caused it.
- The hub serialises each message once and sends the same text to every client.
- Nothing orders the sync channel against RPC replies. [05](05-commit-gate.md) §3.3 deals with the one place this matters.

## 4. Connect, resume, resync

```mermaid
sequenceDiagram
    participant C as Client link
    participant H as Sync hub
    C->>H: connect, with the epoch and last seq it holds
    alt epoch matches and the buffer still holds everything after that seq
        H-->>C: hello, resumed true
        H-->>C: the missed messages, in order
    else server restarted, or the buffer has rolled past that seq
        H-->>C: hello, resumed false
        C->>C: run the resync procedure
    end
    loop while connected
        H-->>C: messages as they are published
        H-->>C: hb after 15 s of silence
    end
```

- The server picks a random `epoch` at start. It keeps replicated messages for 60 seconds, up to 5,000 messages or 16 MiB, in memory.
- A client connects with `?epoch=…&after=…`. Recovery is whole or refused: the server never sends a partial replay. This is the offset-and-epoch pattern used by Centrifugo [31].
- A first connection has no epoch and always resyncs.
- **Why 60 seconds.** A client replays what it missed through upstream's handlers, which raise alerts stamped with the time of the replay. Upstream itself drops alerts for events more than a minute old (`src/stores/notification/index.js:985-988`). A longer replay would raise alerts for old events as if they had just happened. A client that was away longer resyncs, which is quiet. No row is lost either way ([03](03-guarantees.md) §3, path 7).
- The buffer sizes are starting values. They are tuned with the soak test in [10](10-delivery-plan.md), phase 2.

## 5. Liveness and limits

| Rule | Value |
|---|---|
| Server pings each client | every 20 s; drops a client that does not answer in 10 s |
| Client reconnects when it has seen nothing | for 45 s |
| Server closes a client whose send buffer passes | 8 MiB |
| Reconnect back-off | 1 s doubling to 10 s, with jitter |

Close codes: `4001` slow consumer, `4002` unsupported protocol, `4003` server shutting down, `4004` replaced by the same client id. The server does not use 1000 or 1001 for these.

`protocol` is an integer. A change to any message is a MINOR release. A client that connects with a different protocol is closed with `4002` and tells the user to update.

## 6. The link

One module holds the connection logic for both clients: connect, authenticate, resume, dispatch, RPC, and device-event upload. It has two transports.

| Transport | Used by | Socket and requests |
|---|---|---|
| browser | web client | native `WebSocket` and `fetch`, with the session cookie |
| electron | desktop renderer | IPC to the main process, which holds the token and owns the socket, as it does now |

The Electron main process stays a relay that passes strings. It loads no shared fork code.

### 6.1 What upstream sees

`src/services/websocket.js` is given a `WebSocket` stand-in that opens once and stays open. The link delivers the `raw` of each `vrc` message to it as a normal `message` event.

- A reconnect of the real socket is invisible to upstream. Upstream's reconnect and "graceful close" logic is never reached, which removes causes 2 and 3 of the Refresh burst ([01](01-problems.md) §3).
- When upstream calls `reconnectWebSocket()`, the stand-in closes and reopens without touching the network.
- Upstream opens its socket only after the friends list has loaded (`src/services/websocket.js:44`). Messages that arrive before that are held and delivered when the stand-in opens. Today those frames are lost.

The link also reports its state (`connected`, `reconnecting`, `resyncing`) for the UI.

### 6.2 What it replaces

- `client-web/shims/stream-reconnect.js`, `client-web/shims/stream-frames.js`, `client-desktop/shims/pipeline-relay.js` and the stream wiring in `client-web/bootstrap.js`.
- `server/src/pipeline-relay.js` as the place where frames are fanned out. The hub taps the server's pipeline socket instead of subclassing `WebSocket` for the fan-out.
- The cross-import of `server/src/rpc-codec.js` by client shims. The codec moves to `shared/protocol`.

## 7. Resync procedure

A client resyncs on a first connection, when `hello` says `resumed: false`, or when a `resync` message arrives.

1. Hold incoming `vrc`, `observed`, `row` and `changed` messages.
2. On a desktop, wait until the device outbox is acknowledged ([06](06-device-channel.md) §3). Step 5 rebuilds the player list from the database, so the server must have the device's lines first.
3. Read the settings the client caches again.
4. Clear upstream's "friends loaded" flag (`watchState.isFriendsLoaded`). Upstream then behaves as it does during login: alerts are muted (`src/stores/notification/index.js:958`) and friend-log changes are not derived (`src/coordinators/friendRelationshipCoordinator.js:187`, `:264`).
5. Reload through the proxy with upstream's own functions: the current user, then the friend log and friends list (`friendStore.resetFriendLog`, `friendStore.getFriendLog`). `getFriendLog` sets the flag again when its friends refresh finishes (`src/stores/friend.js:914-929`). Upstream's watchers on the flag then reload memos, notes, the player list and the overlay feed from the database (`src/stores/user.js:478`, `src/stores/gameLog/index.js:165`, `src/stores/sharedFeed.js:87`).
6. Re-run the table loaders: `feedStore.feedTableLookup`, `gameLogStore.gameLogTableLookup`, `friendStore.initFriendLogHistoryTable`, `notificationStore.initNotifications`.
7. Deliver the held messages in order. Rows already in a table are skipped ([05](05-commit-gate.md) §3.3).

Steps 4 and 5 are the body of upstream's login-time load (`runInitFriendsListFlow`, `src/coordinators/friendSyncCoordinator.js:98`) without its error branch, which logs the client out. A resync that fails is retried with a back-off and the client stays signed in.

A stale replica converges without creating rows, because its derived writes go nowhere, and without a burst of alerts, because of step 4. The Refresh button keeps upstream's behaviour and becomes harmless for the first reason.

Cost: a resync is a login-time load without the sign-in. It happens after a server restart or a disconnect longer than the buffer covers. Several clients resyncing together share their VRChat requests ([05](05-commit-gate.md) §5.3).

This procedure drives upstream state in a way upstream only does at login. It is confirmed by a spike before phase 2 is built ([09](09-tests.md) §6, SP3).

## 8. Security requirements

These apply to the new endpoints from their first version.

- `/api/sync` authenticates on the upgrade request with the same session or bearer token as `/api/rpc`.
- A cookie-authenticated upgrade is refused unless its `Origin` is the server's own.
- `/api/device/*` requires the same authentication, limits the body to 1 MiB and 1,000 events, and validates every event against its schema.
- A device id is a name, not a credential. Any signed-in client can post device events. This is the trust level of today, where any signed-in client can write rows directly.
- `config` messages never carry a server-only key. This depends on the settings-target fix ([10](10-delivery-plan.md) §3).
- `observed` carries only objects a signed-in client could fetch itself.

## 9. Health

`GET /api/health` (authenticated) reports:

- event-loop delay at the 50th and 99th percentile, from `perf_hooks.monitorEventLoopDelay()` [49];
- sync clients, with each one's send-buffer size and last acknowledged ping;
- the replay buffer's `seq` range and byte size;
- database queue depth ([07](07-database-worker.md));
- whether the server is signed in to VRChat, and the age of the last pipeline frame;
- each device's session state, cursor and last contact ([06](06-device-channel.md));
- the protocol version.

The same figures are logged once a minute. This is enough for one process; no tracing framework is added.

## 10. RPC reliability

The link owns every RPC, so it is where retries live. The reasoning and the step-by-step are in [03](03-guarantees.md) §5.

| Rule | Value |
|---|---|
| Request id | a UUID per call, sent as `X-Vrcx-Request` |
| Timeout per attempt | 30 s; none for `maintenance` methods |
| Retried on | network error, timeout, 5xx |
| Retry window | 60 s, back-off 0.5 s doubling to 5 s |
| Not retried | 4xx replies, and an "outcome unknown" reply |
| When the window ends | the call rejects as now, and the link shows one "not saved" toast for a write |

On the server:

- A repeat of a request that is still running waits for that run and gets its result. This holds for reads too, so a retry never starts a slow query a second time.
- The request id of every write, and of every request to VRChat that is not a `GET`, is recorded ([07](07-database-worker.md) §7). A repeat of a finished request gets the stored reply.
- Reads and proxied `GET`s are not recorded.

Sources cited as [n] are listed in [08](08-structure-and-tooling.md) §8.
