# 04. Sync channel

Part of the [single-owner sync spec](README.md). This document specifies the one channel that carries state from the server to clients, and the client module that uses it. It replaces `/api/stream`, the `vrcx-headless-*` frames and three client shims. It is built in phase 2 ([10](10-delivery-plan.md) §2): 2.1 protocol, 2.2 hub, 2.3 link and browser transport, 2.4 Electron transport, 2.5 messages and relay policy, 2.6 resync, 2.7 request ids (once spike SP7 has passed or its fallback is chosen, [03](03-guarantees.md) §5), 2.8 health, after spike SP3 (2.0).

Row pushes ([05](05-commit-gate.md)) are the reason this comes first. A client that misses a pushed row has no other way to learn of it, so the channel must detect a gap and recover from it.

## 1. Endpoints

| Endpoint                                                        | Direction                     | Carries                                                                                                                                                                 |
| --------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/sync?protocol=…&client=…&epoch=…&after=…` (WebSocket) | server to client only         | every message in §2. The query is the connect request (§4.1).                                                                                                           |
| `POST /api/rpc`                                                 | client to server, with reply  | reads, user writes, the VRChat proxy. Gains a request id and retries (§10). Which targets and methods a client may call is in [13](13-access-control.md).               |
| `POST /api/device/*`                                            | desktop to server, with reply | `hello`, `events`, `release-seat` and `forget`, from a bearer-authenticated desktop session only (§8, [13](13-access-control.md) §4.8). See [06](06-device-channel.md). |

Requests and replies stay on HTTP. They carry large bodies and need no ordering against the stream.

## 2. Messages

Each frame is one JSON object with a type `t`. Replicated messages carry a sequence number `seq` that rises by one. Schemas: [appendix B](appendix-b-schemas.md).

| `t`            | Purpose                                                                      | Payload                                                          | `seq` |
| -------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----- |
| `hello`        | first frame of a connection                                                  | `protocol`, `serverVersion`, `epoch`, `seq`, `resumed`, `server` | no    |
| `vrc`          | a VRChat pipeline frame, verbatim                                            | `raw`                                                            | yes   |
| `observed`     | objects the server saw in a REST response                                    | `kind`, `items`, `by`, `catchUp`                                 | yes   |
| `row`          | rows the server committed                                                    | `set`, `rows`                                                    | yes   |
| `changed`      | a set changed; re-read it                                                    | `set`, `by`                                                      | yes   |
| `notification` | a pipeline notification the server has already handled                       | `json`                                                           | yes   |
| `notice`       | something the server did on the user's behalf ([05](05-commit-gate.md) §7.6) | `kind`; `level` and `text` for a toast, `items` for a dialog     | yes   |
| `config`       | a settings key changed                                                       | `key`, `value`, `removed`, `version`, `by`                       | yes   |
| `resync`       | the client must rebuild (§4.3)                                               | `reason`                                                         | no    |
| `hb`           | idle heartbeat                                                               | `seq`                                                            | no    |

`by` is the id of the client that caused the message. A client ignores `observed`, `changed` and `config` messages it caused.

- **`observed` kinds** are those of [05](05-commit-gate.md) §5.2: `user`, `currentUser`, `publicProfile`, `group`, `groupList`, `notification`, `hiddenFriendRequest`, `notificationV2` and `groupInstances`. Favourites are not a kind: the server re-runs its own favourites loaders instead (§5.2 there).
- **Applying `observed`: only when signed in.** A client applies an `observed` message only while `watchState.isLoggedIn` is true, and otherwise drops it; its own sign-in loads the same state. It applies a `currentUser` item only when the item's `id` equals `userStore.currentUser.id`. Both rules are needed because `applyCurrentUser` is not harmless on a client that is not signed in: when `watchState.isLoggedIn` is false (the check at `src/coordinators/userCoordinator.js:806`, in `applyCurrentUser` at `:792`), its `else` branch builds a new current user and ends with `runFirstLoginFlow(ref)` (`:952`), which sets `watchState.isLoggedIn` without the rest of the sign-in. A client on the Login page, at the 2FA prompt or in its start-up auto-login would otherwise be half signed in by the server's 5-minute `getCurrentUser` poll. Scenario S40 ([09](09-tests.md) §2).
- **Applying `observed`: the server's catch-up is muted.** When the server's own VRChat pipeline reconnects after an unexpected close, upstream's catch-up runs `refreshNotifications` and `refreshFriends` (`src/services/websocket.js:75-83`); when `superviseSession` signs the server in again, the sign-in flow reloads the same lists. Every client missed the same frames, because frames reach clients only through the server, so each would derive the same online, location and status changes stamped "now" and raise them as alerts. The server therefore tags the `observed` messages its catch-up produces with `catchUp: true`: requests issued inside an async scope it opens around the reconnect handler and the re-sign-in carry the tag. A client applies a `catchUp` message with the resync flag set (§7.1 step 4), so the alerts are muted as during a resync, and clears the flag when the message's apply functions have settled. [05](05-commit-gate.md) §5.4 defines both client rules. Scenario S41 ([09](09-tests.md) §2).
- **`changed` sets** are those of [05](05-commit-gate.md) §4: `friendLog`, `gamelog` and `tempAutoAccept`. `gamelog` is also published when the server deletes an API-written world-join row that a replay has replaced ([06](06-device-channel.md) §5.8).
- **`notice` kinds.** `toast` carries the text of one of the four toasts upstream raises when it acts on its own (auto invite, auto decline, Auto Change Status, old-print clean-up). `inventoryBundles` and `freeStoreItems` carry the items of the dialog the server's 3-hourly check opened; a client adds the items its dialog does not already hold and shows it ([05](05-commit-gate.md) §7.5).

- **Merged `changed`.** The server coalesces `changed` for a set to one message per second ([05](05-commit-gate.md) §4). A merged message carries `by: null` unless every change it stands for came from the same client. Otherwise a client that caused one of several changes would ignore the message and miss the others.
- **`hello` versions.** `protocol` is the integer in §5. `serverVersion` is the server's `MAJOR.MINOR`, so a client can tell an older server from a newer one. `server` names the server, as today.
- **`config` versions.** `version` is the key's version after the write, a counter the server keeps per key and raises in the same transaction as the write ([05](05-commit-gate.md) §8.4). A client applies a `config` message only if its version is newer than the one it holds, so a held or late message never moves a value back. The client's config shim keeps the version beside the cached value and sends it as `base` when it writes a whole-value key (§10).
- **Version 0 before task 3.5.** Versions exist only from task 3.5, which adds `config_version`. Until then every `config` message carries `version: 0`, meaning unversioned, and a client applies it unconditionally, in `seq` order. That is safe: every write during a resync's hold is held and delivered in order (§7.2), so the last message for a key is the latest value. Task 3.5 starts versions at 1, with its PROTOCOL bump (§5), so a client of 3.5 never sees an unversioned message.
- **Read replies carry the version.** From task 3.5 the reply to every `config` read is `{value, version}` ([appendix B](appendix-b-schemas.md) §3.2). The shim records the version and returns only the value, so `configRepository`'s signatures stay byte-identical (AGENTS.md §2, invariant 4). Today's shim already sends every read to the server the first time (`client-web/shims/config.ts:111-123`), so a client holds a version for every key it has read, and a whole-value write always has a `base`: upstream reads such a key before it writes it. A key never stored has version 0.

### 2.1 Which config writes are published

- A write whose value equals the stored value is not published, and does not raise the key's version. The server compares before it writes, and stores nothing. A raised but unpublished version would make every other client's next write of the key look stale ([03](03-guarantees.md) §5).
- Every value a `config` message carries is built by the same read function in `server/src/rpc-access.ts` that answers an RPC read, the settings snapshot and a `request.status` reply: server-only keys left out, `savedCredentials` redacted, read-only overrides applied ([13](13-access-control.md) §4.3).
- A write a client made is published for every key except the server-only keys ([13](13-access-control.md) §4.2), and except the keys only the server writes, whose client writes are ignored and stored nowhere ([05](05-commit-gate.md) §1.3).
- `savedCredentials` is published without its value, so every client re-reads the redacted copy, in which a saved password is a fixed placeholder ([13](13-access-control.md) §4.2, §4.3; [appendix B](appendix-b-schemas.md) §3.3). The config shims never cache `savedCredentials` as written: they read it again each time, so a write the server merged cannot leave a stale copy in the writer. A write the server makes to it is not published at all (below).
- A write the server made itself is published only for keys on an allow-list: the settings in [05](05-commit-gate.md) §8.1's key-to-field table and the non-setting keys clients read, listed in [05](05-commit-gate.md) §8.2, such as `isGameNoVR`. Everything else the server writes stays on the server. That includes `savedCredentials`, which `updateStoredUser` rewrites every hour (`src/stores/auth.js:388-411`, called from `src/stores/updateLoop.js:76`), and every server-only key. A test fails if a key on [13](13-access-control.md)'s server-only list is ever published.
- A value over 64 KiB is left out of the message, as today; the client drops its cached copy and reads the key again when it needs it.

## 3. Ordering

- The hub assigns `seq` when a message is published. A client receives messages in `seq` order with no gap, or its connection closes.
- A pipeline frame is published before the server handles it. A `row` is published after its insert commits. So the `row` for an event always follows the `vrc` frame that caused it.
- **After commit, never before.** A message that reports a database or settings write (`row`, `changed`, `config`) is published only once that write has committed. A write inside one of the gateway's transactions (a user write with its request record, a settings write with its version, [07](07-database-worker.md) §3.3) queues its messages on the transaction; they are published in order after the worker reports the `COMMIT`, and discarded on `ROLLBACK`. A write outside a transaction has committed when its statement settles. So no client is shown a row that was rolled back because the request record's insert, or the `COMMIT` itself, failed.
- The hub serialises each message once and sends the same text to every client.
- Nothing orders the sync channel against RPC replies. [05](05-commit-gate.md) §3.3 deals with the one place this matters.

## 4. Connect, resume, resync

```mermaid
sequenceDiagram
    participant C as Client link
    participant H as Sync hub
    C->>H: connect, with protocol, client id, epoch and last seq
    alt protocol differs
        H-->>C: close 4002, saying whether the client is newer or older
    else epoch matches, the buffer holds everything after that seq, and the replay is within the limit
        H-->>C: hello, resumed true
        H-->>C: the missed messages, in order, with flow control
    else server restarted, the buffer has rolled past that seq, or the replay is too large
        H-->>C: hello, resumed false
        C->>C: run the resync procedure
    end
    loop while connected
        H-->>C: messages as they are published
        H-->>C: hb after 15 s of silence
    end
```

- The server picks a random `epoch` at start. It keeps replicated messages for 60 seconds, up to 5,000 messages or 16 MiB, in memory.
- Recovery is whole or refused: the server never sends a partial replay. This is the offset-and-epoch pattern used by Centrifugo [31].
- A first connection has no epoch and always resyncs.
- **Not before the account is initialised.** The hub accepts a connect for an account only after the server's own sign-in flow has initialised it: the friend log is built and the friend order applied ([05](05-commit-gate.md) §1.3). Until then the upgrade is refused with 503 and `Retry-After`, and the link retries with its back-off (§5). Otherwise a client that connected first could run the one-shot initialisers itself.
- **A client that signs the server in is not kept waiting.** When the server's stores are signed out, a client can sign in through the server's cookie jar (a proxied `GET auth/user` that succeeds, [13](13-access-control.md) §4.4). Today the server notices only on its next retry of `scheduleSessionRestoreRetries` (`server/src/session.ts:179`), whose delays grow to 5 minutes (`RETRY_STEADY_STATE_MS`, `:147`), and the client would have no stream until then. So a proxied `auth/user` that succeeds while the server is signed out starts the server's restore at once, and the retry loop's next delay starts again from its first value. A test signs a client in while the server is signed out and expects `/api/sync` to accept it within one restore, not one retry period.
- **Why 60 seconds.** A client replays what it missed through upstream's handlers, which raise alerts stamped with the time of the replay. Upstream itself drops alerts for events more than a minute old (`src/stores/notification/index.js:914-917`, and `:871-873` for the repeating alarm). A longer replay would raise alerts for old events as if they had just happened. A client that was away longer resyncs, which is quiet. No row is lost either way ([03](03-guarantees.md) §3, path 7).
- The buffer sizes are starting values. They are tuned with the soak test, which runs in its own scheduled workflow (`soak.yaml`, item 2.9), not in the test job ([10](10-delivery-plan.md) §2).

### 4.1 The connect request

The client connects with `?protocol=<n>&client=<id>&epoch=<epoch>&after=<seq>`. `epoch` and `after` are left out on a first connection. Schema: [appendix B](appendix-b-schemas.md) §1, `ConnectQuery`.

- `protocol` lets the server refuse a mismatch before it sends anything (§5).
- `client` is the id the client sends as `X-Vrcx-Client` on RPC. It fills `by`, and it is how `4004` finds the connection a new one replaces.
- A malformed query is refused at the upgrade with 400.

### 4.2 Resume and the slow-consumer rule

A resume can replay up to 16 MiB, and the slow-consumer rule closes a client whose send buffer passes 8 MiB (§5). Without care a resume would trip the rule and loop: resume, close, resume.

- A resume whose replay is larger than 4 MiB, half the send limit, is refused: the server answers `hello` with `resumed: false` and the client resyncs.
- An accepted replay is sent with flow control. The hub writes the next part only when the socket's buffer has drained below 1 MiB.
- The slow-consumer check ignores the replay and counts only what is buffered beyond it. Live messages published during the replay queue behind it, in order.
- Scenario S35 ([09](09-tests.md)) covers a replay over the limit: one resync, no loop.

### 4.3 When the server sends `resync`

Most causes of a rebuild are a new connection: a restart changes the epoch, a slow consumer is closed with `4001`, and a gap the client sees makes it reconnect. The server sends a `resync` message to a live connection in one case only.

| `reason`   | When                                                                                                                                                                                                                                                                                                                                               | Phases |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `pipeline` | The server's own VRChat pipeline reconnected after an unexpected close, or the server signed in to VRChat again after losing its session (`superviseSession`, `server/src/session.ts:267`). The server runs upstream's catch-up (`src/services/websocket.js:75-83`), but in phase 2 its REST replies do not reach clients, so the clients rebuild. | 2 only |

**How the server notices.** Upstream's own flag for an unexpected close (`webSocketClosedGracefully`, `src/services/websocket.js:28`, set at `:98`) is private to that module, so the hub uses two signals of its own: its tap on the server's pipeline socket sees a new socket open after the previous one closed with a code other than 1000 or 1001, and `superviseSession` reports a sign-in again once the friends list has loaded. Either one sends `resync` in phase 2, and from phase 3 opens the async scope whose `observed` messages carry `catchUp: true` (§2).

From phase 3 the catch-up's REST replies reach clients as `observed` ([05](05-commit-gate.md) §5), tagged `catchUp: true` and applied with alerts muted (§2), so the server stops sending `resync` and the catch-up stays as quiet as the resync it replaces. The message type is removed with phase 3's PROTOCOL bump. The reason values `gap`, `epoch` and `overflow` of the earlier draft are removed: none of them was ever sent to a live connection.

**Gaps the client sees.** `hb` carries the last `seq` the hub published. The client checks it against the last `seq` it received, and checks that every replicated message's `seq` is one more than the last. On a gap it closes the socket and reconnects with `after`, which resumes or resyncs. It does not rely on the server alone to notice.

## 5. Liveness and limits

| Rule                                            | Value                                                                         |
| ----------------------------------------------- | ----------------------------------------------------------------------------- |
| Server pings each client                        | every 20 s; drops a client that does not answer in 10 s                       |
| Client reconnects when it has seen nothing      | for 45 s                                                                      |
| Server closes a client whose send buffer passes | 8 MiB, not counting a resume's replay (§4.2)                                  |
| Reconnect back-off                              | 1 s doubling to 10 s, with jitter                                             |
| Sync connections                                | at most 32 in all and 8 per session; more are refused at the upgrade with 503 |

Close codes: `4001` slow consumer, `4002` unsupported protocol, `4003` server shutting down, `4004` replaced by the same client id, `4005` the session was revoked or expired (§8). The server does not use 1000 or 1001 for these.

`protocol` is an integer. A change to any message is a MINOR release, and every MINOR of this plan bumps it (item 0.14). A client that connects with a different protocol is closed with `4002`. The close reason says whether the client is `newer` or `older` than the server, and gives the server's `MAJOR.MINOR`.

| Client  | Compared with the server | What the client does                                                                                                                                                            |
| ------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| browser | either                   | reloads the page, which loads the bundle the server serves. From item 0.6 that bundle matches the server's MINOR.                                                               |
| desktop | older                    | tells the user to update, through the fork updater                                                                                                                              |
| desktop | newer                    | tells the user the server is older and the desktop must be downgraded by hand. The updater only moves up ([10](10-delivery-plan.md) §7, R10). Checked before connecting, below. |

**Version check before connecting** (item 2.4). A desktop compares its own `MAJOR.MINOR` with the server's before it opens `/api/sync`. The check runs in the Electron main process, not in the renderer: the renderer's `getUpdateInfo` (`client-desktop/shims/update-service.ts:15-20`) is an RPC, and a mismatched desktop must send none. The main process already holds both versions at start-up: its own from `app.getVersion()`, and the server's from `GET /api/update-info`, an unauthenticated request (`server/src/http-server.ts:1043-1049`) that `overlay/src-electron/forkUpdater.js:295-308` already makes, whose `serverVersion` is a full version such as `20261114.10.0` (`server/src/web-bundle.ts:174`) whose first two parts it compares. If the server is older, the desktop shows the "downgrade by hand" message itself and does not connect. The `4002` close cannot do this on its own: a server from before phase 2 has no `/api/sync`, and destroys an upgrade to any path other than `/api/stream` and `/api/agent` without a reply (`server/src/http-server.ts:685-690`), so the desktop would see only failed connections and retry for ever. A browser needs no check, because the server serves its bundle. If the update service cannot be reached, the desktop connects and relies on `4002`.

Until the desktop is downgraded it neither syncs nor sends RPC. In phases 2 to 4A, before the outbox exists, the game-log lines it reads in that time are lost; [10](10-delivery-plan.md) §5 says so for rollbacks.

`hello.protocol` is a number, not a fixed value in the schema. A server too old to read the connect request's `protocol` still sends `hello`. The client compares and handles a mismatch as `4002`, instead of failing to parse the frame.

## 6. The link

One module holds the connection logic for both clients: connect, authenticate, resume, dispatch, RPC, and device-event upload. It has two transports.

| Transport | Used by          | Socket and requests                                                                |
| --------- | ---------------- | ---------------------------------------------------------------------------------- |
| browser   | web client       | native `WebSocket` and `fetch`, with the session cookie                            |
| electron  | desktop renderer | IPC to the main process, which holds the token and owns the socket, as it does now |

The Electron main process stays a relay that passes strings. It loads no shared fork code.

**The link imports nothing from upstream.** `shared/link` is not an allowed importer of `vrcx/src/**` ([08](08-structure-and-tooling.md) §2). Everything in this document that touches upstream state is a store action the client seam shims (`client-web/`, `client-desktop/`) pass to the link when they create it: applying `vrc`, `observed` and `config` messages, the row router and its table reload ([05](05-commit-gate.md) §3), and each step of the resync (§7): setting the resync flag, the reload, the login-time loaders and `AppDebug.dontLogMeOut`. The link owns the transport, the order of the steps, the hold and the retries; the shims own every call into upstream.

**Backpressure in the Electron relay.** `webContents.send` has no flow control (`src-electron/serverConnection.js:350-357` today), so a renderer that falls behind would let the main process queue messages without limit. The relay keeps a count of bytes sent to the renderer and not yet acknowledged; the renderer acknowledges by IPC as it dispatches. Past 8 MiB the main process stops reading the server socket (`ws.pause()`), so the server's send buffer grows instead and the hub's slow-consumer rule (§5) closes the connection. It reads again when the renderer catches up. After a close the renderer reconnects and resumes or resyncs, as a slow browser does.

### 6.1 What upstream sees

`src/services/websocket.js` is given a `WebSocket` stand-in that opens once and stays open. The link delivers the `raw` of each `vrc` message to it as a normal `message` event.

- A reconnect of the real socket is invisible to upstream. Upstream's reconnect and "graceful close" logic is never reached, so its catch-up refresh, which today runs in every client after every server restart ([01](01-problems.md) §3), is replaced by the resume or resync below.
- **The `auth` precondition.** Upstream constructs its socket only after a real `GET auth` request for a pipeline token (`initWebsocket`, `src/services/websocket.js:43-60`). A failure there is logged and not retried, so upstream would never open its socket and every frame would stay held. `request('auth')` has no other caller in `src/**`. From task 0.1c the server answers `GET <endpoint>/auth` itself, with `{ok: true, token: 'headless'}`, and never forwards it to VRChat ([13](13-access-control.md) §4.1). The link goes one step further: the client's `webapi` target gives the same answer without a request, so the precondition holds while the server is unreachable. The stand-in ignores the token.
- **`reconnectWebSocket()`** (`src/services/websocket.js:175-181`) closes the stand-in and calls `initWebsocket` again. With the client's own `auth` answer this reopens the stand-in without touching the network. Without that answer it would send a request, so the earlier draft's "without touching the network" did not hold.
- **`wsState.connected`** (`src/services/websocket.js:37-41`) is driven by the link's state, not by the stand-in, which never closes. It is `false` while the link is reconnecting, so upstream's status display tells the truth.
- **Frames before upstream opens.** Upstream opens its socket only after the friends list has loaded (`src/services/websocket.js:44`). Messages that arrive before that are held and delivered when the stand-in opens. Today those frames are lost. The hold has the bounds of the resync hold (§7.2): past them the link discards it and resyncs once upstream opens.

The link also reports its state (`connected`, `reconnecting`, `resyncing`) for the UI.

### 6.2 What it replaces

- `client-web/shims/stream-reconnect.ts`, `client-web/shims/stream-frames.ts`, `client-desktop/shims/pipeline-relay.ts` and the stream wiring in `client-web/bootstrap.ts`.
- `server/src/pipeline-relay.ts` as the place where frames are fanned out. The hub taps the server's pipeline socket instead of subclassing `WebSocket` for the fan-out.
- The cross-import of `server/src/rpc-codec.ts` by client shims. The codec moves to `shared/protocol` (task 2.1). Its round-trip property test ([09](09-tests.md) §4) covers, in phase 2, JSON values with `Map`, `Set` and `undefined` in arrays, the three cases the codec tags today (`server/src/rpc-codec.ts:1-20`); the manifest of task 3.1 then narrows it to the values the manifest allows.

`/api/stream`, `server/src/pipeline-relay.ts`'s fan-out and the three stream shims are removed in task 2.4, once both clients use the link (2.3 for the browser, 2.4 for the desktop). They are unused from then, and knip, blocking from task 0.10, fails on unused files.

## 7. Resync procedure

A client resyncs on a first connection, when `hello` says `resumed: false`, or when a `resync` message arrives (§4.3). The link runs the steps; each call into upstream below is one of the actions the seam shims inject (§6).

**A client that is not signed in** (`watchState.isLoggedIn` false: the Login page, the 2FA prompt, the start-up auto-login) does not rebuild. Its resync re-reads the settings (step 3), delivers the held `config` messages, drops every other held message and runs nothing else; in particular it never calls `runInitFriendsListFlow`. Its own sign-in loads the state, as `observed` messages are dropped for the same reason (§2).

The procedure has two forms. The **desktop form** is used on a desktop whose game is running (`gameStore.isGameRunning` when the resync starts). The **full form** is used everywhere else: every browser, and a desktop whose game is not running. They differ in one thing: the desktop form never clears upstream's "friends loaded" flag.

**Why the desktop form.** Clearing `watchState.isFriendsLoaded` on a desktop whose game is running corrupts its instance state:

- photon-id lines from the log are dropped while it is false (`src/coordinators/gameLogCoordinator.js:355`);
- `getCurrentInstanceUserList` does nothing while it is false (`src/stores/instance.js:1181`);
- setting it true again runs `tryLoadPlayerList` (watcher at `src/stores/gameLog/index.js:164-171`), which replaces `lastLocation` from the database and loses each player's `lastAvatar`, the photon state and the join times kept in memory.

A desktop's instance state comes from its own log file. A sync gap never makes it stale, so it needs no rebuild. The rule applies in every phase. It fixes the corruption that phases 2 to 4A would otherwise cause on every resync during play.

### 7.1 Steps

1. **Hold** incoming `vrc`, `observed`, `row`, `changed`, `notification`, `notice` and `config` messages (§7.2). Set the resync flag (step 4).
2. **Wait for this device's outbox**, only on a desktop that holds the seat with its game running ([06](06-device-channel.md) §5.5). Note the outbox's last event number `n` when the resync begins, and wait only until the server has acknowledged up to that `n` ([06](06-device-channel.md) §3), for at most the 60-second RPC window. Events added later are not waited for. Every other client skips this step. It makes the tables re-read in step 6 hold the device's own lines.
3. **Read the cached settings again.** Compare each re-read value with the client's previous cached value, and pass each difference to `handleConfigFrame` (`client-web/shims/config-sync.ts:72-93`), which applies a live setting or shows the reload prompt, as a `config` message would. From task 3.5, record each key's version from the reply (§2). From task 5.1 the step takes the settings snapshot again (`config.snapshot`, [appendix B](appendix-b-schemas.md) §1, `ConfigSnapshot`) instead of re-reading each cached key, and diffs it against the cache the same way. An entry replaces the cached value only if its version is not older than the cached one; a removed key arrives as a tombstone with its version and clears a cached value whose version is not newer. In a new server epoch (the server restarted, perhaps on an imported or restored database whose versions start again lower) the snapshot instead replaces the cache whatever the versions, and a cached key it does not list is cleared; the first resync after the first snapshot does the same, as that snapshot's epoch is not known. Either way, a key this client wrote while the snapshot was on its way is left as the client has it. Held `config` messages are delivered at step 7 under the version rule, so one older than the snapshot changes nothing and one newer is applied. Without tombstones a key set and then removed during the hold could not be told from a key the snapshot had not yet seen, and a held message could bring the removed value back (decision P5-D1, below).
4. **Mute alerts.** Task 2.6 builds the flag and its hook. The link sets a resync flag, through an injected action, in a fork module, `src/shared/utils/resyncState.js` (an overlay file, with the patch below). Upstream's two alert functions return early while it is set, through a one-condition hook beside their existing `isFriendsLoaded` checks (`playNotyAlarm` at `src/stores/notification/index.js:867`, its check at `:868`; `playNoty` at `:886`, its check at `:887`). A fail-closed scan, also task 2.6, checks that every call to an alert sink in `src/stores/notification/**` sits inside a hooked function, and fails if a hooked function's name is missing ([05](05-commit-gate.md) §5.4). This needs an upstream patch, `patches/fork-hooks/resync-alert-mute.patch`, listed in [10](10-delivery-plan.md) §6.1. No alias or overlay can do it: both functions are closures inside the store's setup and are called directly, so neither an alias nor a replaced store action reaches them, and the only other inputs they read are the flag the desktop form must not touch, the event's time, the user's status and the filter settings, which would mean writing settings. In the full form clearing `isFriendsLoaded` mutes them as well; the flag is set in both forms so there is one rule. The same flag mutes `observed` messages from the server's catch-up (§2).
5. **Reload** (§7.3).
6. **Re-read the tables.** The feed and game-log tables are re-read through the row router's own reload ([05](05-commit-gate.md) §3.5). Task 2.6 builds that reload and its drift test, ahead of the rest of the router in 3.2, so phase 2's resync needs nothing from phase 3. The reload reads with the table's current filter and assigns the result. Upstream's `feedTableLookup` and `gameLogTableLookup` are not called: they write the table's filter settings first (`src/stores/feed.js:144-147`, `src/stores/gameLog/index.js:388-389`), and those writes would be published as config changes to every client. Then `friendStore.initFriendLogHistoryTable` and `notificationStore.initNotifications`. `initNotifications` runs `refreshNotifications` and, on a desktop, the fork's 14-day `backfillNotificationsFromGameLog` (`src/stores/notification/index.js:1187-1197`). The backfill is skipped while the resync flag is set (task 2.6). The check sits in `src/stores/notification/gameLogNotifications.js`, which is already a fork overlay file, so it needs no patch. A resync does not change the log, so the backfill would find nothing new.
7. **Deliver the held messages** in order, then clear the resync flag. Rows already in a table are skipped ([05](05-commit-gate.md) §3.3).

A resync that fails is retried with a back-off and the client stays signed in.

### 7.2 Held messages

- The hold is bounded: 60 seconds or 16 MiB, the size of the hub's buffer. On overflow the link drops what it holds and starts the resync again.
- The link records the `seq` of the last message received when step 5 starts. Held `vrc` and `observed` messages at or before that `seq` are dropped: the REST reload in step 5 reads the state they describe, and replaying an older frame on top of it could move a friend back to a stale location.
- Held `row`, `changed`, `config`, `notification` and `notice` messages are all delivered. A `row` is skipped if the table already has it. A `config` message is applied only if its `version` is newer than the one step 3 recorded, from a read reply or the snapshot; before task 3.5 every version is 0 and held messages are applied in order (§2). A `notification` and a `notice` are events, not state, and nothing else delivers them.
- **Open decision P5-D1** (before task 5.1; [10](10-delivery-plan.md) §8, [plans](plans/README.md)): how the snapshot shows a removed key. Recommended, and assumed above: tombstones, `{removed: true, version}`, which need `config_version` to keep a removed key's row ([appendix B](appendix-b-schemas.md) §4). The alternative is a sequence point: the snapshot carries the hub's `seq` at the time of the read, and the client drops held `config` messages at or below it. Tombstones keep the rule per key and need nothing from the hub.
- The pre-open hold (§6.1) has the same bounds.

### 7.3 The reload

**Full form.** The link reloads the current user, then calls upstream's exported `runInitFriendsListFlow` (`src/coordinators/friendSyncCoordinator.js:98`) instead of copying its body. It sets `AppDebug.dontLogMeOut` for the duration of the call, so a failure takes no logout branch (`:115-121`), and restores the previous value afterwards. Nothing else reads `AppDebug.dontLogMeOut` (`src/services/appConfig.js:22`, `friendSyncCoordinator.js:116`). The flow clears `isFriendsLoaded`, resets the friend log and reloads it with the friends list; `getFriendLog` sets the flag again when its friends refresh finishes (`src/stores/friend.js:914-929`). With the logout branch skipped, a failure leaves the flag `false`, so the link detects failure by `watchState.isFriendsLoaded` still being false when the call returns, and retries. The flow's later steps run as at login: `syncFriendSearchIndex` for each friend, `tryApplyFriendOrder`, `getAllUserStats` and `seedFriendOnlineSince` (`:123-130`). Its legacy migration runs only while an old `VRCXStorage` key exists, and removes that key (`src/stores/friend.js:901-908`), so on a resync it does nothing.

**Desktop form.** The link reloads the current user and calls `friendStore.refreshFriends()` with `isFriendsLoaded` left `true`. It then runs the flow's later steps itself (`syncFriendSearchIndex`, `tryApplyFriendOrder`, `getAllUserStats`, `seedFriendOnlineSince`), and the loaders of the `isFriendsLoaded` watchers that are safe to repeat (§7.4). With the flag `true`, upstream derives friend-log entries from the refresh (`src/coordinators/friendRelationshipCoordinator.js:187`, `:264`). Their alerts are muted by step 4. From phase 3 their writes go nowhere ([05](05-commit-gate.md) §2). In phase 2 they reach the database as today's Refresh does, and `feed-dedup` drops a friend-log row the server already wrote.

### 7.4 Login-time loaders

A resync does not change `watchState.isLoggedIn`, so loaders keyed on it do not run. The full form toggles `isFriendsLoaded`, so loaders keyed on that do run; the desktop form does not. Each such loader is either called by the resync or recorded here as safe to skip.

| Watcher                                                                        | Loads                                                         | Resync                                                                                                                       |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/stores/favorite.js:211` (`isLoggedIn`)                                    | `initFavorites`: favourite groups and lists, local favourites | call `initFavorites`: favourites changed elsewhere during the gap are seen only this way                                     |
| `src/stores/group.js:199` (`isLoggedIn`)                                       | `initUserGroups`                                              | call: groups joined or left during the gap                                                                                   |
| `src/stores/moderation.js:39` (`isLoggedIn`)                                   | `runRefreshPlayerModerationsFlow`                             | call                                                                                                                         |
| `src/stores/instance.js:169` (`isLoggedIn`)                                    | `getInstanceJoinHistory`, a database read                     | call: rows were written during the gap                                                                                       |
| `src/stores/avatar.js:45` (`isLoggedIn`)                                       | `getAvatarHistory` (database) and `preloadOwnAvatars`         | call `getAvatarHistory`. Skip `preloadOwnAvatars`: own avatars change only by upload, and the list reloads when it is opened |
| `src/stores/world.js:41` (`isLoggedIn`)                                        | `preloadOwnWorlds`                                            | skip, for the same reason                                                                                                    |
| `src/stores/user.js:462` (`isLoggedIn`)                                        | clears state on logout only                                   | nothing to do                                                                                                                |
| `src/stores/user.js:1018` (`isLoggedIn`)                                       | cosmetics, client config, purchases                           | skip: a sync gap does not change what the client shows from them; refreshed at the next sign-in                              |
| `src/stores/feed.js:30`, `src/stores/notification/index.js:151` (`isLoggedIn`) | the feed table, `initNotifications`                           | covered by step 6                                                                                                            |
| `src/stores/user.js:478` (`isFriendsLoaded`)                                   | memos and notes                                               | full form: runs. Desktop form: call the same two loaders                                                                     |
| `src/stores/friend.js:378` (`isFriendsLoaded`)                                 | online-friend counter                                         | full form: runs. Desktop form: call it                                                                                       |
| `src/stores/sharedFeed.js:87` (`isFriendsLoaded`, `isFavoritesLoaded`)         | the overlay feed                                              | full form: runs. Desktop form: call its loader                                                                               |
| `src/stores/gameLog/index.js:165` (`isFriendsLoaded`)                          | `tryLoadPlayerList`                                           | full form: runs, and returns at once when no game is running. Desktop form: never; that is the point of the form             |
| `src/stores/vr.js:32`, `src/stores/auth.js:114` (`isFriendsLoaded`)            | `vrInit`; `initWebsocket` and `IPCAnnounceStart`              | full form: run, harmlessly (the stand-in is already open). Desktop form: skip; nothing they set depends on the gap           |

**Group instances.** Besides the watchers, the resync fetches the group instances, in both forms and only while `watchState.isFriendsLoaded` is true, as the update loop does every 5 minutes (`src/stores/updateLoop.js:85-89`): `groupRequest.getUsersGroupInstances()`, then `handleGroupUserInstances` with the reply (`src/coordinators/groupCoordinator.js:1130`). It is an automatic `GET`, shared between clients resyncing together ([05](05-commit-gate.md) §5.3). Today the server replays the last group-instances frame to each new `/api/stream` connection, because without it a client's Groups sidebar stayed empty for up to 5 minutes, which was found live (`server/src/http-server.ts:619-640`). The hub's 60-second buffer does not replace that replay, and this fetch does. It is not a watcher, so the contract test below does not see it; the resync's own test checks it.

The table is not kept complete by hand. Today `src/**` has about 35 `watch` calls on `watchState.isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded`; the rest only clear state or close dialogs. A contract test parses `src/**` with a parser, not a regular expression, finds every `watch` whose source reads one of those three flags, and compares the list with the resync's table, where each entry is "call", "covered by step n" or "skip" with its reason. It fails on a watcher missing from the table, on a table entry whose watcher has gone, and if it finds no watchers at all ([09](09-tests.md) §3).

### 7.5 Result and cost

A stale replica converges without creating rows, because its derived writes go nowhere from phase 3, and without a burst of alerts, because of step 4. The Refresh button keeps upstream's behaviour and becomes harmless for the first reason.

Cost: a resync is a login-time load without the sign-in. It happens after a server restart, a disconnect longer than the buffer covers, or, in phase 2 only, a reconnect of the server's pipeline. Several clients resyncing together share their VRChat requests ([05](05-commit-gate.md) §5.3). The 14-day notification backfill is not part of it (step 6).

This procedure drives upstream state in a way upstream only does at login. It is confirmed by spike SP3, item 2.0, before any link work: a hand-driven prototype check that, on a desktop mid-game, the player list, `photonLobby` and each player's `lastAvatar` are unchanged and nothing logs the client out ([09](09-tests.md) §6). Scenarios S12 and S29 are task 2.6's acceptance; S2, which also needs the resync to write no row, is phase 3's ([09](09-tests.md) §2).

## 8. Security requirements

These apply to the new endpoints from their first version. The access rules for RPC itself are in [13](13-access-control.md).

- `/api/sync` authenticates on the upgrade request with the same session or bearer token as `/api/rpc`.
- **Origin.** Every cookie-authenticated request that changes state is refused unless the browser's `Sec-Fetch-Site` is `same-origin` (when the browser sends it, it decides alone) or, without it, its `Origin` is the server's own, and, where it has a body, unless its `Content-Type` is `application/json`. The server's own origin is `VRCX_PUBLIC_ORIGIN` when the operator sets it; otherwise, under `trustProxy`, the one `X-Forwarded-Host` and `X-Forwarded-Proto` give; otherwise `Host`. Browsers send `Sec-Fetch-Site` only to HTTPS and `localhost` origins; over plain HTTP behind a reverse proxy that rewrites `Host`, a comparison with `Host` alone would refuse every request. The rule covers every cookie-authenticated non-`GET` route: `POST /api/rpc`, the `/api/sync` upgrade, `POST /api/keys`, `DELETE /api/keys/{id}`, `POST /api/web/session/refresh` and `/api/logout` ([13](13-access-control.md) §4.7). Bearer-token requests are exempt: a browser does not attach them across origins. This is item 0.4, and it applies to today's endpoints before this channel exists.
- **Revocation.** Each socket is tagged with the `jti` of the session that opened it. When that session is revoked or expires, the server closes its sockets with `4005`. Revocations are kept in a fork table, `revoked_session` (`jti`, expiry; [appendix B](appendix-b-schemas.md) §4), and pruned once the token has expired, so a server restart does not revive a revoked token. Today they are held in memory (`revokedTokenIds`, `server/src/http-auth.ts:73-74`) and a restart clears them (item 0.4). A session refresh does not close anything: the old session's sockets move to the new one, so other open tabs do not reconnect and run upstream's catch-up refresh. The link treats a `4005` close as signed out: it stops reconnecting and shows the sign-in page ([13](13-access-control.md) §4.7). `PUT /api/import` and `/api/session/refresh` take a bearer token only (13 §4.7).
- **Connection caps.** At most 32 sync connections in all and 8 per session (§5).
- **Device endpoints.** `POST /api/device/hello`, `POST /api/device/events`, `POST /api/device/release-seat` ([06](06-device-channel.md) §5.4) and `POST /api/device/forget` ([06](06-device-channel.md) §5.5; [appendix B](appendix-b-schemas.md) §2) accept only a bearer-authenticated desktop session: they read only the `Authorization` header. A cookie session, which is what a browser holds, is refused with 403, so a web page cannot register devices, take the seat or post game-log lines. `POST /api/session/refresh` also reads only the header, so a browser cannot trade its cookie for a bearer token ([13](13-access-control.md) §4.8). The Origin rule above therefore never applies to them. A test sends each with a cookie session and expects the refusal, and with a bearer token for the same session and expects it to be accepted. They also limit the body to 1 MiB and 1,000 events, and validate every event against its schema. Device counts and the seat's queue are capped ([06](06-device-channel.md) §5.5).
- A device id is a name, not a credential. Any signed-in desktop can post events for any device id. This is the trust level of today, where any signed-in client can write rows directly.
- **`config` messages** never carry a server-only key or a secret, never carry the value of `savedCredentials`, and carry a key the server wrote only if it is on the publish allow-list (§2.1). Their values come from the same read function as every other config read path (§2.1). Item 0.1c's server-only keys make this possible. A test fails if a key on [13](13-access-control.md)'s server-only list is ever published.
- `observed` carries only objects a signed-in client could fetch itself, and only from responses whose final URL is on the VRChat API host with no redirect off it (item 0.2).

## 9. Health

`GET /api/health` (authenticated) reports:

- event-loop delay at the 50th and 99th percentile, and the longest single block, from `perf_hooks.monitorEventLoopDelay()` [49];
- sync clients, with each one's send-buffer size and last acknowledged ping;
- the replay buffer's `seq` range and byte size, and the number of resumes refused for size (§4.2);
- the database gateway's queue depth, statements in flight, and the longest single main-thread block per kind of operation ([07](07-database-worker.md) §3.5);
- whether the server is signed in to VRChat, and the age of the last pipeline frame;
- the server's memory, from `process.memoryUsage()` (`rss` and `heapUsed`), which the soak test reads for its memory-growth limit ([09](09-tests.md) §2.1);
- each device's session state, cursor and last contact, which device holds the seat, and the dead-letter count per kind with the newest error ([03](03-guarantees.md) §4.1). The desktop client offers "release seat" and "forget device" (`POST /api/device/release-seat`, `POST /api/device/forget`), which only a bearer-authenticated desktop session can use: a browser sees the seat but can neither release it nor forget a device ([06](06-device-channel.md) §5.4, §5.5; [13](13-access-control.md) §4.8);
- the warnings [13](13-access-control.md) puts here: `enablePrimaryPassword` on in the database (§4.2 there), and a stored `VRCX_forkUpdateRepo` the server does not follow (§4.6 there);
- the protocol version and the server's `MAJOR.MINOR`.

Health arrives in task 2.8, before the devices it reports on. Task 2.8 ships the device section empty; task 4.1 fills it, and adds the release-seat and forget routes. The two warnings exist from phase 0 (tasks 0.1b and 0.1c), before health: until 2.8 the server logs them at start-up only.

The same figures are logged once a minute. This is enough for one process; no tracing framework is added.

## 10. RPC reliability

The link owns every RPC, so it is where retries live. The reasoning and the step-by-step are in [03](03-guarantees.md) §5.

| Rule                 | Value                                                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request id           | a random UUID per call, sent as `X-Vrcx-Request`; a header in any other form is refused with 400; a request with no header: see below                    |
| Timeout per attempt  | 30 s; none for `maintenance` methods                                                                                                                     |
| Retried on           | network error, timeout, 5xx                                                                                                                              |
| Retry window         | 60 s, back-off 0.5 s doubling to 5 s                                                                                                                     |
| Not retried          | 4xx replies, and the `unknownOutcome`, `doneNoBody`, `bodyUnavailable`, `idMismatch` and `staleBase` replies                                             |
| When the window ends | "not saved" only if no attempt can have reached the server; otherwise "outcome unknown", settled later by `request.status` ([03](03-guarantees.md) §5.1) |

On the server:

- A repeat of a request that is still running waits for that run and gets its result. This holds for reads too, so a retry never starts a slow query a second time.
- The request id of every write, and of every request to VRChat that is not a `GET`, is recorded with a digest of the call ([03](03-guarantees.md) §5, [07](07-database-worker.md) §7). A write the gateway wraps is recorded in its own transaction; any other write, and a request to VRChat, is recorded `pending` before and `done` after, and a repeat that finds `pending` with no run in progress gets `unknownOutcome` ([03](03-guarantees.md) §5). A repeat of a finished request gets the stored reply, or `bodyUnavailable` or `doneNoBody` ([03](03-guarantees.md) §5.2). A repeat with a different digest is refused with `idMismatch`.
- `request.status(id, heldFor)` answers from the record for 24 hours ([appendix B](appendix-b-schemas.md) §3.1). With no record, it answers `none` ("not saved") while `heldFor`, how long the link has held the id, is under 23 hours, and `expired` ("outcome unknown") from then on, because the record may have been pruned ([03](03-guarantees.md) §5.1). It is a target of its own, `request`, on [13](13-access-control.md) §4.4.1's list.
- A settings write is an ordinary `config` write ([05](05-commit-gate.md) §8); there is no `settings` target. A write of a whole-value key carries `base`, the key's version the client last saw, which every read reply gives it from task 3.5 (§2). If `base` is missing, or the server's version is newer, the write is refused with `staleBase` and the current value and version, and the client shows them. An accepted write returns the key's new version as `result.version` ([appendix B](appendix-b-schemas.md) §3.2).
- While it boots or shuts down, the server answers `/api/rpc` with 503 and `notStarted` before it dispatches anything. The link retries it like any 5xx, and knows that attempt did not run. This replaces, for `/api/rpc` only and from task 2.7, today's start-up hold, in which every request waits until the database is ready (`server/src/http-server.ts:548-595`): a held request could not be told apart from one that ran. Every other route keeps the hold, so a browser loading the page during the start-up backup still waits instead of failing.
- **A request with no `X-Vrcx-Request` header** (open decision P2-Q2, before task 2.7; [10](10-delivery-plan.md) §8, [plans](plans/README.md)). The link always sends one, but other callers do not: the desktop main process's reachability check (`overlay/src-electron/serverConnection.js:216-243`, a `config.getString` RPC) and scripts. Recommended: dispatch it without recording it, so it is neither deduplicated nor answerable by `request.status`, and the caller gets no retry from the link. The alternative, refusing it with 400, needs every such caller changed in the same release.
- Reads and proxied `GET`s are not recorded.

Sources cited as [n] are listed in [08](08-structure-and-tooling.md) §8.
