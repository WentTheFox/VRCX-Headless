# Sync channel

How the server keeps every client's view current: one WebSocket, `/api/sync`, carries everything the server publishes, in order and numbered, and one client module, the link (`shared/link`), connects to it, resumes after a short drop, rebuilds after a long one, and makes every RPC. This file also covers RPC reliability (request ids, the request record, `request.status`), because the link owns the retries. The [overview](README.md) explains the model: the server is the only writer, and clients follow what it publishes.

What the server publishes and why (committed rows, re-read sets, observed REST objects, notices, settings) is in [commit-gate.md](commit-gate.md). Who may call which RPC target is in [access-control.md](access-control.md).

## Endpoints

| Endpoint                                                    | Direction                      | Carries                                                                   |
| ----------------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------- |
| `GET /api/sync?protocol=&client=&epoch=&after=` (WebSocket) | server to client only          | every message below                                                       |
| `POST /api/rpc`                                             | client to server, with a reply | reads, user writes, the VRChat proxy, `config.snapshot`, `request.status` |
| `GET /api/health`                                           | client to server               | the figures under "Health"                                                |
| `GET /api/update-info`                                      | anyone, unauthenticated        | the server's full version, read by the desktop's version gate             |

Requests stay on HTTP: they carry large bodies and need no ordering against the stream. A sync client sends nothing but pongs and a close, so the server's `WebSocketServer` for `/api/sync` takes frames of at most 1 KiB (`SYNC_MAX_PAYLOAD_BYTES`, `server/src/http-server.ts`).

## Messages

The schemas are in `shared/protocol/messages.ts`; that module is the authority and both ends import it. Each frame is one JSON object with a type `t`. Replicated messages carry `seq`, which rises by one per message across the whole server.

| `t`            | Purpose                                                                                                                                | `seq` |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| `hello`        | first frame of a connection: `protocol`, `serverVersion` (MAJOR.MINOR), `epoch`, the hub's last `seq`, `resumed`, `server` (host name) | no    |
| `vrc`          | a VRChat pipeline frame, verbatim, of a type the relay policy relays raw                                                               | yes   |
| `observed`     | objects the server (or another client) fetched from VRChat; `catchUp` when the server's own catch-up fetched them                      | yes   |
| `row`          | rows the server committed to one row set                                                                                               | yes   |
| `changed`      | a set changed in a way rows cannot carry; re-read it                                                                                   | yes   |
| `notification` | a pipeline notification the server has already handled                                                                                 | yes   |
| `notice`       | something the server did on the user's behalf: a toast, or dialog items                                                                | yes   |
| `config`       | a settings key changed, with its version                                                                                               | yes   |
| `hb`           | idle heartbeat carrying the hub's last `seq`                                                                                           | no    |

`by` on `observed`, `changed` and `config` names the client whose request caused the message, from its `X-Vrcx-Client` header, or is null for the server's own work. The link drops `config` and `observed` messages it caused (`shared/link/link.ts`); the row router ignores a `changed` it caused. Each message's meaning, and the rules a client applies it by, are in [commit-gate.md](commit-gate.md).

There is no `resync` message. When the server's own pipeline reconnects after an unexpected close, or the server signs in again after losing its session, its catch-up fetches are published as `observed` messages tagged `catchUp` (`server/src/ingest/catch-up-scope.ts`, wrapped around the pipeline socket's `onopen` in `server/src/globals.ts` and around the restore in `server/src/session.ts`), and clients apply them with alerts muted. The channel itself has no gap, so clients neither resume nor resync for it.

## Ordering

- The hub (`server/src/sync/hub.ts`) assigns `seq` when a message is published, serialises it once and sends the same text to every session. A client receives messages in `seq` order with no gap, or its connection closes.
- **A pipeline frame is published before the server handles it.** The tap (`server/src/sync/pipeline-tap.ts`) subclasses the global `WebSocket` and adds its `message` listener in the constructor, before upstream assigns `onmessage`; listeners run in the order they were added. So the `row` for an event always follows the `vrc` frame that caused it. A frame of a type the relay policy does not know is relayed and logged once.
- **After commit, never before.** A message that reports a database or settings write (`row`, `changed`, `config`) is queued with the gateway's `afterCommit` (`server/src/db/gateway.ts`): inside a call's own transaction it is published once the `COMMIT` succeeds and dropped on any rollback; outside one, once the call's statements have settled without error. See [database-worker.md](database-worker.md).
- `notification` is published after the server's handler has run (`server/src/sync/notification-relay.ts`), so an automatic reply it started is already on its way when a client shows the notification.
- Nothing orders the channel against RPC replies. [commit-gate.md](commit-gate.md) covers the one place this matters, a pushed row against a table lookup.

## Connect, resume, resync

```mermaid
sequenceDiagram
    participant C as Client link
    participant H as Sync hub
    C->>H: upgrade with protocol, client id, epoch and last seq
    alt protocol differs
        H-->>C: close 4002, saying whether the client is newer or older
    else same epoch, the buffer holds everything after that seq, and the replay is at most 4 MiB
        H-->>C: hello, resumed true
        H-->>C: the missed messages, in order, with flow control
    else new epoch, the buffer has rolled past that seq, or the replay is too large
        H-->>C: hello, resumed false
        C->>C: resync
    end
    loop while connected
        H-->>C: messages as they are published
        H-->>C: hb after 15 s with nothing sent
    end
```

### The upgrade

`server/src/sync/upgrade.ts` checks, in order:

| Check                                                                                                                                                        | Refusal                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| A cookie request passes the origin rule (`server/src/request-origin.ts`)                                                                                     | 403                                                                                                  |
| A valid session, cookie or bearer                                                                                                                            | 401                                                                                                  |
| The query parses as `ConnectQuery`: `protocol`, `client` (8 to 64 of `[A-Za-z0-9_-]`), optional `epoch` and `after`                                          | 400                                                                                                  |
| `protocol` equals `PROTOCOL`                                                                                                                                 | accepted, then closed at once with 4002 and the reason `{client: 'newer' \| 'older', serverVersion}` |
| The account is ready: initialised once by the server's own sign-in, and signed in with the friends list loaded now (`accountReady`, `server/src/session.ts`) | 503, `Retry-After: 5`                                                                                |
| At most 32 sync connections in all and 8 per session                                                                                                         | 503, `Retry-After: 5`                                                                                |

The protocol check runs before the readiness check, so a mismatched client learns it must update even while the server is signing in. The readiness rule keeps a client from connecting before the server has built the friend log and applied the friend order: a client that connected first would run those one-shot initialisers itself. While the server is still opening its database, the upgrade's socket is paused and handled once it is open, as every other request is held (`server/src/http-server.ts`).

A client that signs the server's cookie jar in (a proxied `GET auth/user` that succeeds while the server is signed out) is not left waiting for the restore loop's next try: the WebApi shim's `onClientSignedIn` listeners (`server/src/shims/webapi.ts`) run, and `server/src/cli.ts` registers `restoreNow` (`server/src/session.ts`) as one, which tries once at once and restarts the loop's delays.

A connection with the same client id as an open one replaces it: the older is closed with 4004. A client id is a random UUID per page load (`client-web/shims/rpc-client.ts`, `client-desktop/shims/agent-rpc.ts`).

### Resume

The hub picks a random `epoch` when the process starts and keeps replicated messages in a replay buffer (`server/src/sync/replay-buffer.ts`) for 60 seconds, up to 5,000 messages or 16 MiB, whichever is reached first. A client resumes only when its `epoch` matches and the buffer still holds the message after its `after`. Recovery is whole or refused: the hub never sends a partial replay.

The epoch also changes when the server's VRChat account changes without a restart: a client's login that changes the session's `auth` cookie to another account (its `GET auth/user` answer naming another user than the server last saw) rotates the epoch (`rotateEpoch` in `server/src/sync/hub.ts`). The replay buffer is cleared, numbering starts at 1 again for the new account's messages, and every sync session is closed with 4006 so each client reconnects and resyncs in the new epoch; replaying the old account's messages to it would show the wrong account's data. A plain `auth/user` read that names another user without changing the session cookie is not an account switch.

**Why 60 seconds.** A replayed frame goes through upstream's handlers, which raise alerts stamped with the time of the replay, and upstream drops alerts for events more than a minute old. A longer replay would announce old events as new. A client away longer resyncs, which is quiet ([decision 0002](../decisions/0002-catch-up-quietly.md)); the Feed and the Game Log still show what happened.

**Resume against the slow-consumer rule.** A replay can be large and the slow-consumer rule closes a client past 8 MiB buffered, so a resume could close itself and loop. `server/src/sync/client-session.ts` prevents it three ways: a resume whose replay is over 4 MiB, half the limit, is answered `resumed: false` and counted in `resumesRefusedForSize`; the replay is written only while the socket buffers less than 1 MiB; and the rule counts only what is buffered beyond the replay. Live messages published during a replay queue behind it, in order.

### Gaps the client sees

The link (`shared/link/link.ts`) checks that each replicated message's `seq` is one more than the last, and that each `hb`'s `seq` equals the last it received (the session sends `hb` only once its queue is empty, so the heartbeat means "you have everything up to here"). A message at or below the last `seq` is ignored. On a gap, or after 45 seconds with nothing received, the link closes and reconnects with `after`, which resumes or resyncs. The first such reconnect is immediate; a repeat before messages arrive in order again goes through the back-off, so a recurring gap cannot loop.

### Resync

A client resyncs when `hello` says `resumed: false`, except on its first connection before it has signed in (its sign-in loads everything), and when the stand-in had to drop held frames. `shared/link/resync.ts` runs the steps; every call into upstream is an action the client passes in (`shared/link/actions.ts`, built in `client-web/shims/link-actions.ts` and `client-desktop/shims/link-actions.ts`).

1. **Hold** every replicated message that arrives.
2. **Wait for a sign-in in progress** to settle (signed out, or signed in with the friends list loaded), for at most 120 seconds, so the rebuild never runs upstream's friends-list flow beside the sign-in's own.
3. **Mute** alerts, and share one toast among request errors (below).
4. **Re-read the settings**: take the settings snapshot again and apply each difference as a `config` message would (below).
5. **Reload from VRChat**, in one of two forms (below), then the login-time loaders the form needs (`client-web/shims/resync-loaders.ts`) and, while the friends list is loaded, the group instances.
6. **Re-read the tables**: the feed and game-log tables through the row router's reload, which reads with the table's current filter and writes no filter setting (`client-web/shims/table-reload.ts`); then `initFriendLogHistoryTable` and `initNotifications`, whose game-log backfill skips itself while the resync flag is set (`overlay/src/stores/notification/gameLogNotifications.js`).
7. **Deliver what was held**, in order, still muted: held messages are what the user missed, not news. `vrc` and `observed` messages at or before the `seq` the reload started at are dropped, because the reload read the state they describe and an older frame on top could move a friend back. Everything else is delivered; a `row` the table already has is skipped, and a `config` message applies only if newer than the version held.

A client that is not signed in, or signs out on the way, only re-reads the settings and is delivered only the held `config` messages. A resync triggered again for a new position while one runs makes it run again before delivering. The hold is bounded like the hub's buffer: past 60 seconds or 16 MiB it is dropped and the resync starts again. A failed run is retried after 2 seconds, doubling to 60, with jitter; the first failure shows one toast, and the mute is off between attempts so errors meanwhile are shown. A run still rebuilding 4 minutes after it muted alerts (a step that never answers, or a run that keeps starting again) is abandoned as failed: it takes no further step and delivers nothing, its mute ends, and its retry waits for the abandoned step to settle, so two rebuilds do not run at once, but for at most 90 seconds: a step that never settles would otherwise stop every retry, so past that the retry starts beside it. A step that fails after its run was abandoned is ignored.

**The two forms.** The full form, used in every browser and on a desktop whose game is not running, calls upstream's `runInitFriendsListFlow` with `AppDebug.dontLogMeOut` set for the call, so a failure takes no logout branch; failure shows as "friends loaded" still false when it returns. The desktop form, used when `gameStore.isGameRunning` is true as the resync starts, calls `refreshFriends()` with "friends loaded" left set and then runs the flow's later steps itself (search index, friend order, user stats, `seedFriendOnlineSince`). Clearing "friends loaded" on a desktop mid-game would drop photon-id lines from the log and make `tryLoadPlayerList` replace the instance state from the database. A desktop's instance state comes from its own log, which a sync gap never makes stale. The trial that chose this design is [decision 0016](../decisions/0016-resync-keeps-desktop-instance-state.md).

**Login-time loaders.** A resync never changes `isLoggedIn`, so loaders keyed on it do not run by themselves; the full form toggles `isFriendsLoaded`, so loaders keyed on that run in that form only. `LOGIN_LOADERS` in `client-web/shims/resync-loaders.ts` records, for every upstream `watch` on `isLoggedIn`, `isFriendsLoaded` or `isFavoritesLoaded`, whether the resync calls its loader (and in which forms), another step covers it, or it is skipped and why. `server/test/contract/login-loaders.test.ts` parses upstream and fails on a watcher missing from the list, an entry whose watcher has gone, or no watchers found.

**The mute.** `overlay/src/shared/utils/resyncState.js` holds one flag. While it is set, `playNoty` and `playNotyAlarm` return early (`patches/fork-hooks/resync-alert-mute.patch`), and `$throw` shows its request errors in one shared toast, each replacing the last, rather than one per failed request (`patches/fork-hooks/resync-request-toasts.patch`): the flag is global, so hiding them would also hide the failure of a request the user made meanwhile. The resync and a `catchUp` apply each hold their own reason for it, so one ending does not unmute the other. A notification delivered while muted keeps the mute until its store has handled it, which may be after the resync has ended (`applyServerNotification`, `client-web/shims/link-actions.ts`). A flag still set after 5 minutes clears itself, so a mute nobody ended cannot silence alerts until the next reload. That is longer than the resync's own 4-minute run limit, so it never unmutes a rebuild that is still applying what it held (`server/test/link/resync.test.ts`). `server/test/contract/alert-sinks.test.ts` fails on an alarm, flash, speech or toast call outside the two hooked functions. The server never sets the flag.

**Settings on a resync.** `revalidateConfigCache` (`client-web/shims/config-sync.ts`) calls the config repository's `refreshSnapshot(epoch)` (`client-web/shims/config-repository.ts`), which loads a fresh `config.snapshot` into the config cache (`shared/link/config-cache.ts`):

- In a new epoch, and on the first resync of a page (whose first snapshot's epoch is not recorded), the snapshot replaces the cache whole, versions included, and a cached key it does not list is cleared. The server may have restarted on an imported or restored database whose versions start again lower, and only this brings the client to it.
- In the same epoch, an entry replaces the cached one only at the same or a newer version.
- Either way, a key this client is writing, or wrote while the snapshot was on its way, is left as the client has it.

A removed key comes as a tombstone with its version, so a held `config` message older than the removal cannot bring the value back. Each key whose value changed is applied as a `config` message would be: live, or with the reload prompt (`client-web/shims/settings-live.ts`). Held `config` messages are then delivered under the version rule. If the snapshot cannot be taken, the resync fails and retries.

## The settings snapshot

`config.snapshot` (no arguments) answers every config key a client may read, with its version, in one reply (`server/src/http/config-snapshot.ts`; schema `ConfigSnapshot`). Keys are lowercased and without `config:`. Each value goes through `readConfigForClient` (`server/src/rpc-access.ts`), the read function behind every config getter and `config` message, so server-only keys are absent, `savedCredentials` is redacted and the primary-password flag reads as off. A value over 64 KiB keeps its entry and version without the value; a key over 256 characters is left out. Values and versions come from one statement, so they are read at one point. `config.snapshot` is on the do-not-store list, so its reply is never written to the request record.

The client's config shim takes the snapshot on its first read, which every read waits for, and answers typed reads from it by `src/services/config.js`'s own rules; a value only the server holds, and `savedCredentials`, are read over RPC every time. How settings are published and versioned is in [commit-gate.md](commit-gate.md).

## Liveness and limits

| Rule                                        | Value                                                                                                  | Where                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------- |
| Server pings each client                    | every 20 s; terminated without a pong in 10 s                                                          | `client-session.ts`   |
| Heartbeat                                   | after 15 s with nothing sent                                                                           | `client-session.ts`   |
| Client reconnects when it has heard nothing | after 45 s                                                                                             | `shared/link/link.ts` |
| Slow consumer                               | closed with 4001 past 8 MiB buffered beyond a replay                                                   | `client-session.ts`   |
| Reconnect back-off                          | 1 s doubling to 10 s, jitter of 20% either way; the browser's `online` event cuts a pending wait short | `shared/link/link.ts` |
| Connection caps                             | 32 in all, 8 per session                                                                               | `upgrade.ts`          |

Close codes are in `shared/protocol/version.ts`:

| Code | Meaning                                                  | The link                                                                      |
| ---- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 4001 | slow consumer                                            | reconnects with back-off                                                      |
| 4002 | unsupported protocol                                     | stops; see below                                                              |
| 4003 | server shutting down                                     | reconnects with back-off                                                      |
| 4004 | replaced by a newer connection with the same client id   | stops, and asks the user to reload                                            |
| 4005 | the session was revoked or expired                       | stops; the browser reloads to its sign-in, the desktop logs out of the server |
| 4006 | the server switched VRChat account and rotated its epoch | reconnects at once and resyncs in the new epoch                               |

A refused upgrade reaches the link as an ordinary failed connection, retried with back-off. Revocation and expiry: each sync socket is tagged with its session's `jti` and expiry; a revocation closes its sockets with 4005, an expiry sweep does the same, and a session refresh moves the sockets to the new session instead of closing them (`server/src/http-server.ts`).

## Protocol versions

`PROTOCOL` (`shared/protocol/version.ts`) is an integer, raised with every MINOR release that changes a message. `server/scripts/release-plan.ts` makes any change under `shared/` a MINOR, so a client and a server of different MINORs never meet on one protocol by accident. Two checks keep them apart:

- **The server's 4002.** The upgrade closes a mismatched client with 4002 and a reason naming which side is newer and the server's MAJOR.MINOR. The link also compares `hello.protocol` itself (the schema takes any number there, so an old server's `hello` parses) and treats a mismatch as a 4002. On either, the link stops, closes and refuses every RPC (`versionMismatch`). The browser reloads, which loads the bundle the server serves for its own MINOR, at most once a minute so a stale bundle cannot loop the page (`client-web/shims/install-link.ts`). An older desktop opens the fork updater's check; a newer one shows a persistent "install the matching version by hand" toast, since the updater only moves up (`client-desktop/shims/link-actions.ts`).
- **The desktop's gate.** Before it opens `/api/sync`, the Electron main process compares its own MAJOR.MINOR (`app.getVersion()`) with the server's, from `GET /api/update-info` (`overlay/src-electron/serverConnection.js`, `isNewerThanServer`). If the app is newer, it opens no socket and reports a `versionMismatch` event; every RPC is answered `versionMismatch` without a request. The check runs in the main process because the renderer's own update check is an RPC, and an app newer than its server must send none. It matters for a server too old to speak this protocol, which would otherwise refuse the upgrade without a 4002 and leave the desktop retrying for ever. A reported version is trusted for 5 minutes (30 seconds for a failed ask); if `/api/update-info` cannot be reached, the desktop connects and relies on 4002. An older app is left to 4002 and the updater.

## The link

`shared/link` holds the connection logic both clients share: connect, resume, gap detection, resync, dispatch and RPC. It imports nothing from upstream or `server/`; everything that touches upstream state is an action the client's seam shims pass in, and the link owns only the transport, the order of steps, the hold and the retries.

| Transport               | Used by          | Socket and requests                                                                                                    |
| ----------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `transport-browser.ts`  | web client       | native `WebSocket` and `fetch`, same origin, session cookie                                                            |
| `transport-electron.ts` | desktop renderer | IPC to the main process, which holds the bearer token and owns the socket (`overlay/src-electron/serverConnection.js`) |

The Electron main process is a relay that passes strings and loads no shared fork code. Each `open`, `close` and `versionMismatch` event names the query of its socket, and the renderer takes messages only once its current socket has opened, so an earlier socket's events still in flight are ignored. The renderer acknowledges each frame as it dispatches it; past 8 MiB unacknowledged the main process stops reading the socket (`ws.pause()`), so the server's buffer grows instead and its slow-consumer rule applies, and it reads again below 4 MiB.

The link's states are `connecting`, `connected`, `reconnecting`, `versionMismatch` and `stopped`. Development builds validate every frame against `ServerMessage`; production builds trust their own server. Installation: `client-web/shims/install-link.ts` (started from `client-web/bootstrap.ts` once the session exists) and `client-desktop/shims/install-link.ts` (from `client-desktop/shims/install-globals.ts`, in headless mode only).

### What upstream sees

`src/services/websocket.js` is given a `WebSocket` stand-in (`shared/link/stand-in.ts`) that opens once and never closes on its own, fed the `raw` of each `vrc` message. A reconnect of the real connection is invisible to upstream, so upstream's own reconnect and catch-up never run in a client; resume and resync replace them.

- **Only for the sentinel address.** The shims replace `window.WebSocket` with the stand-in and pin `AppDebug.websocketDomain` to its sentinel, `vrcx-sync:`, ignoring writes. A sign-in sets that address from the login's endpoint, and without the pin a client would open its own VRChat pipeline beside the server's and answer notifications itself, which only the server may do. Any other address gets the real constructor.
- **The `auth` precondition.** Upstream opens its socket only after a `GET <endpoint>/auth` for a pipeline token, and does not retry a failure. Both clients' `webapi` targets answer that request themselves, without a request (`client-web/shims/pipeline-token.ts`), so upstream opens the stand-in even while the server is unreachable. The stand-in ignores the token.
- **`wsState.connected`** follows the link, not the stand-in: it is false while the link reconnects.
- **Frames before upstream opens.** Upstream opens its socket only once the friends list has loaded. Frames that arrive before are held and delivered when it opens; past 60 seconds or 16 MiB the hold is dropped and the link resyncs once the stand-in opens.
- **Group instances.** Upstream fetches them only in its polling loop, which runs on the server, and the hub does not replay the last answer. So each client loads them when a sign-in finishes (`loadGroupInstancesOnSignIn`, `client-web/shims/link-actions.ts`) and a resync loads them itself.

## RPC reliability

The link makes every RPC (`shared/link/rpc.ts`); the server answers through `server/src/http/rpc-reliability.ts`. A user's change is applied once, or reported as of unknown outcome and settled later.

### On the client

| Rule                | Value                                                                                                             |
| ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Request id          | a random UUID per call in `X-Vrcx-Request`, kept across its retries; the client id goes in `X-Vrcx-Client`        |
| Timeout per attempt | 30 s; none for the database `maintenance` methods                                                                 |
| Retried on          | a network error, a timeout, a 5xx                                                                                 |
| Retry window        | 60 s from the first attempt; back-off 0.5 s doubling to 5 s                                                       |
| Not retried         | other replies, and a reply `code` on any reply under 500 (a 5xx with a `code`, `notStarted` included, is retried) |

A call is a write unless `isReadCall` says it only reads, by the same classing the server uses. When the window ends:

- **Not saved**: no attempt can have reached the server. Every attempt was refused before it was sent (the transport can tell only where the cause is named: `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`), or the server answered 503 `notStarted`, which it sends while it boots or shuts down, before dispatching anything.
- **Unknown**: any other case. A browser `fetch` network error, a timeout, or a 502 or 504 from a proxy all leave open that an attempt ran. The call rejects with `unknownOutcome`, the user is told the change may not be saved, and the link keeps the id.

Kept ids are settled when the link next connects (or at once if it is connected): it calls `request.status(id, heldFor)`, where `heldFor` is the milliseconds since the first attempt by the wall clock, which keeps counting while the machine sleeps. An answer of `running` is asked again with back-off, up to 15 times, then at the next connection. A machine that slept through the window does not resend; it asks instead. Each call shows at most one toast, and a kept id one more when settled (`RPC_TOASTS`). Upstream callers see the same `Error` rejections as before; the toasts make a failure visible where a caller drops its promise.

A `bodyUnavailable` reply to a change with a read twin (`shared/link/read-twins.ts`, which lists one: `PUT users/{id}`, a status change, read back with `GET auth/user`) is answered by re-reading with the twin. Without a twin, the call rejects and the user is told the change was saved but its result cannot be shown.

### On the server

| Call                                                                                                                    | Recorded                                                                            |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| a `db` user write the gateway wraps, a `config` write                                                                   | in the write's own transaction, with its reply: after a crash both exist or neither |
| any other write, a non-`GET` to VRChat through `webapi`, `apikeys` other than `list`, `tempAutoAccept` other than `get` | `pending` before it runs, `done` with its reply after                               |
| reads, `GET`s to VRChat, `config.snapshot`, every other target                                                          | not at all                                                                          |
| a request with no `X-Vrcx-Request` (the desktop main process's reachability check, scripts)                             | not at all, and run as before                                                       |

`recordKind` in `server/src/http/rpc-reliability.ts` decides; the table is `rpc_request` (`server/src/db/rpc-request.ts`), a fork-owned table created at start-up. The rules:

- An `X-Vrcx-Request` that is not a UUID is refused with 400, so a client cannot choose ids that collide with another's.
- One id names one call: the digest is a SHA-256 of the target, method and encoded arguments, and a repeat with another digest gets `idMismatch` and runs nothing.
- A repeat while the first run is still going waits for it and gets its result, reads too, so a retry never starts a slow query twice.
- A repeat of a finished call gets the stored reply. A body over 64 KiB is not written to the table; it is kept in memory for 60 seconds (at most 32 MiB of such replies, oldest dropped first), after which a repeat gets `bodyUnavailable`. A do-not-store reply (`apikeys.create`, `config.snapshot`, a proxied request to a route whose reply may carry a credential; `isDoNotStore` in `server/src/rpc-access.ts`) is recorded with no body, and a repeat gets `doneNoBody`. Neither is ever an empty success.
- A repeat that finds `pending` with nothing running means the server stopped mid-call: it gets `unknownOutcome` and the call is not run again. Such a call is applied at most once, never guaranteed exactly once.
- For a proxied VRChat request, the recorded status and success are VRChat's, so a change VRChat refused is not reported as saved.
- While the server boots or shuts down, `/api/rpc` answers 503 with `notStarted` before dispatching anything (`server/src/http-server.ts`). Every other route keeps the start-up hold, so a browser loading the page during the start-up backup waits instead of failing.

**`request.status`.** Target `request`, method `status`, arguments `[id, heldFor]` (schemas in `shared/protocol/rpc.ts`). It answers `running` while a run is in progress, `done` with the stored success, status and error, `interrupted` for a `pending` record with nothing running, and, with no record, `none` while `heldFor` is under 23 hours and `expired` from then on. The record is kept 24 hours and pruned hourly; a missing record proves nothing ran only while any attempt's record would still be kept, less an hour for adjustments to the server's clock. `heldFor` is a duration, so the two machines' clocks need not agree. On `none` or `expired` the server records the id as `refused`, so a copy of the request still in transit, held by a proxy say, is refused with `idMismatch` when it arrives and "not saved" stays true. A request that arrives while a status question about its id is being answered waits for the answer, and a wrapped write whose id was refused meanwhile fails its record's insert and rolls back, so an id is never both refused and run.

**Start-up backups** empty `rpc_request` in each snapshot copy (`server/src/db/backup.ts`): a restored backup must not answer a repeat with a reply from before the restore, and replies should not sit in a file kept for days.

## Health

`GET /api/health` (any valid session) reports what `collectHealth` in `server/src/http/health.ts` gathers: the protocol and MAJOR.MINOR; event-loop delay at the 50th and 99th percentile and the longest block, over a minute that starts afresh; each sync client's buffered bytes and time since its last pong, the hub's epoch, the replay buffer's `seq` range and bytes, and resumes refused for size; the database gateway's queue depth, statements in flight and longest block per lane; requests in flight; whether the server is signed in to VRChat and the age of its last pipeline frame; the desktops and the game seat ([device-channel.md](device-channel.md)); warnings an operator should act on (`enablePrimaryPassword` on, an update repository stored in Settings that is not followed); and `process.memoryUsage()`. `serve` logs the counts once a minute (`healthLogFields`), with the longest block since the previous line so a stall between lines is never missed.

## Changing it

| To change                                        | Edit                                                                                                                       | Tests that guard it                                                                                                                                                             |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A message's shape, or add one                    | `shared/protocol/messages.ts`, raise `PROTOCOL`, then the hub's and link's `REPLICATED` sets and the resync's `HELD_TYPES` | `server/test/protocol/messages.test.ts`, `server/test/link/link-dispatch.test.ts`                                                                                               |
| Buffer, liveness or back-off figures             | `replay-buffer.ts`, `client-session.ts`, `hub.ts` (`maxResumeBytes`), `shared/link/link.ts` (`LINK_TIMINGS`)               | `server/test/sync/*.test.ts`, `server/test/sync/resume.property.test.ts`, `server/test/link/link-gap.test.ts`, scenario S35 in `server/test/scenarios/sync.integration.test.ts` |
| Who may connect                                  | `server/src/sync/upgrade.ts`                                                                                               | `server/test/sync/upgrade.test.ts`                                                                                                                                              |
| The resync's steps or forms                      | `shared/link/resync.ts`, `client-web/shims/link-actions.ts`, `client-desktop/shims/link-actions.ts`                        | `server/test/link/resync.test.ts`, `server/test/link/web-actions.test.ts`, `server/test/link/desktop-actions.test.ts`, scenarios S2, S12 and S29                                |
| A login-time watcher upstream added              | `client-web/shims/resync-loaders.ts`                                                                                       | `server/test/contract/login-loaders.test.ts`                                                                                                                                    |
| Settings on resync                               | `shared/link/config-cache.ts`, `client-web/shims/config-repository.ts`                                                     | `server/test/config-cache.test.ts`, `server/test/link/config-revalidate.test.ts`, `server/test/scenarios/config-snapshot.integration.test.ts`                                   |
| The stand-in                                     | `shared/link/stand-in.ts`                                                                                                  | `server/test/link/stand-in.test.ts`                                                                                                                                             |
| The Electron relay or the desktop's version gate | `overlay/src-electron/serverConnection.js`, `shared/link/transport-electron.ts`                                            | `server/test/electron-sync-relay.test.ts`, `server/test/link/electron-transport.test.ts`, `server/test/link/desktop-update-mismatch.test.ts`                                    |
| Retries and `request.status` on the client       | `shared/link/rpc.ts`, `shared/link/read-twins.ts`                                                                          | `server/test/link/rpc-retry.test.ts`, `server/test/link/retry.property.test.ts`, `server/test/link/read-twins.test.ts`                                                          |
| What is recorded, and how a repeat is answered   | `server/src/http/rpc-reliability.ts`, `server/src/db/rpc-request.ts`                                                       | `server/test/rpc-reliability.test.ts`, scenarios S19 to S22, `server/test/scenarios/request-record.integration.test.ts`                                                         |
| Health                                           | `server/src/http/health.ts`                                                                                                | `server/test/http/health.test.ts`                                                                                                                                               |

The whole system's test map, the soak and the benchmarks are in [testing.md](testing.md).
