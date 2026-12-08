# 07. Database worker

Part of the [single-owner sync spec](README.md). This document specifies how SQLite moves off the server's event loop. It depends on nothing else in the plan and is built first, because the guarantees in [03](03-guarantees.md) rely on it ([10](10-delivery-plan.md) §1).

## 1. Why a worker

`node:sqlite` is synchronous, and Node 24 has no asynchronous API for it; one is proposed and not merged [38][40]. Every statement therefore runs on the thread that also serves the pipeline, the timers and every client. The pacer bounds a run of statements to 50 ms slices. It cannot split one slow statement.

A worker thread is the way to get the calls off the loop with the driver Node ships.

```mermaid
flowchart LR
    UP["Upstream data layer<br/>src/services/database"] --> SQ["window.SQLite<br/>(contract unchanged)"]
    FK["Fork modules<br/>caches, API keys, cookies"] --> GW
    SQ --> GW["Gateway, main thread<br/>order, transactions, timing"]
    GW -->|"message per statement"| WW["Writer worker<br/>the only read-write connection"]
    WW --> DB[("VRCX.sqlite3")]
    RPC["Client read over RPC"] -.->|"optional"| RW["Read worker<br/>read-only connection"]
    RW -.-> DB
```

## 2. Writer worker

One `worker_threads` worker owns the only connection that writes.

- **Contract.** The main thread keeps the `window.SQLite` contract, which is already asynchronous (`src/services/sqlite.js` is its only caller). Each call becomes a message. Row shape, parameter coercion and the pragmas stay as `server/src/shims/sqlite.js` has them (AGENTS.md §3.3).
- **Order.** Messages are handled first in, first out.
- **Errors.** The driver's message text is passed through unchanged, because `handleSQLiteError` matches on it.
- **Prepared statements** are cached in the worker by SQL text.
- **Rows** cross the thread boundary by structured clone. They are arrays of primitives, so this is cheap; a clamp on large reads (§4) bounds the worst case.
- **Worker exit.** If the worker dies, the server exits with a non-zero code and its supervisor restarts it. Respawning inside the process could resume in the middle of a transaction.
- **Shutdown.** The server stops taking requests, lets device ingest finish the line it is on, waits for the worker's queue to empty, and then closes the connection. This replaces the flush the pacer needs today.
- **Other commands.** The CLI commands that are not `serve` keep a direct in-process connection.
- **Single-writer lock and start-up backup** are unchanged. The backup runs before the worker opens the file.

## 3. Gateway

The gateway is the main-thread half. It adds four things the bare worker does not give.

- **Transaction ownership.** It tracks which async context issued `BEGIN` and holds other callers' statements until `COMMIT` or `ROLLBACK`. Without this, an unrelated statement that arrives between two awaited statements of a transaction would run inside it. The transaction-owner work in progress for the pacer has the same rule; it is carried over.
- **Settled statements.** It knows which statements a piece of work issued, and can wait until they have all settled. Two callers use this:
  - an RPC reply. Many facade methods drop their SQL promise ([01](01-problems.md) §7), so today the reply says "ok" whatever happened. The reply then reports the real outcome.
  - device ingest, which acknowledges a line only when its rows are stored ([06](06-device-channel.md) §4).
- **One transaction per user write.** For a `user` write over RPC, the gateway runs the method's statements and the request record as one transaction ([03](03-guarantees.md) §5). Three upstream methods issue their own `BEGIN` and `COMMIT` (`src/services/database/activityV2.js:252-279`, `src/services/database/mutualGraph.js:43-102`, `src/services/database/index.js:236-240`). Inside the outer transaction the gateway runs those as a savepoint and its release. Spike SP7 confirms this before it is relied on ([09](09-tests.md) §6).
- **Timing.** It records queue depth and per-statement time for health ([04](04-sync-channel.md) §9).

## 4. Fork modules

Server code that holds the connection directly today moves to the gateway: `user-cache`, `entity-cache`, `seen-avatars`, `api-keys`, `cookies`, `discord-ids` and two public-API queries. Their calls become asynchronous, which changes their callers.

A lint rule allows `node:sqlite` imports only under `server/src/db/`.

The manifest clamps the size argument of the large reads (`lookupFeedDatabase`, `lookupGameLogDatabase`). That bounds a reply whatever the number of workers.

## 5. Pragmas

Reviewed in the same change, against SQLite's own documentation [41][42]:

- `synchronous=FULL`, set explicitly. The shim sets no sync level today (`server/src/shims/sqlite.js:114-117`). It runs at `FULL` because that is the default of the SQLite build in Node 24.21.0 (checked locally), and a later Node could change it. `NORMAL` is faster, but under WAL it can lose the last commits in a power loss, and an acknowledged write must survive one ([03](03-guarantees.md) §3, path 8). With the worker the cost of the sync is off the event loop;
- a `journal_size_limit`, and a periodic `wal_checkpoint(TRUNCATE)`;
- `PRAGMA optimize` on a timer.

`vacuum` and `optimize` requested by a client are `maintenance` methods and run in the worker like any statement, so they no longer freeze the server.

## 6. Read worker (optional)

A second worker with a read-only connection runs whole `read` methods for client RPCs. The SQL, the row mapping and the JSON encoding all happen off the main thread, which forwards bytes. It loads only upstream's data layer.

It is built only if this measurement fails after the writer worker is in: client reads delay writes by more than 250 ms at the 99th percentile under the audit's read workload.

Two connections to one WAL database need SQLite 3.51.3 or later [41]. *Not verified here:* this version floor is from SQLite's WAL documentation as read on 8 December 2026. Node 24.21.0 bundles SQLite 3.53.4 (checked locally). The server checks `process.versions.sqlite` before starting the read worker.

## 7. Fork-owned tables

| Table | Holds | Used by |
|---|---|---|
| `device` | id, name, platform, last contact, stream id, last event number, cursor, whether a session is open | [06](06-device-channel.md) |
| `rpc_request` | request id, state, reply, time | [03](03-guarantees.md) §5 |

The server creates them, as it creates `cookies` today. They are additive: an older server ignores them. They join the list of expected schema differences in AGENTS.md §6.3.

## 8. What is deleted

`server/src/shims/sqlite-pacer.js`, `flushPacedSQLite` and its three call sites in `serve`, `pipeline` and `login`.

Sources cited as [n] are listed in [08](08-structure-and-tooling.md) §8.
