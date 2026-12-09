# Appendix B. Message schemas

Part of the [single-owner sync spec](README.md). Written with the Zod 4 API from the installed `zod` package (`zod/v4`). This is a sketch to fix the shapes. It was parsed against sample messages with the installed package (`zod` 3.25.76, which ships the Zod 4 API as `zod/v4`), with stand-in method lists for the access lists of §3. The module in `shared/protocol` (item 2.1) is the authority once it exists.

The server validates everything it receives. A client validates in development builds and trusts its own server in production.

## 1. Sync channel

Described in [04](04-sync-channel.md) §2 and §4.

```ts
import { z } from 'zod/v4';

// Bumped on every MINOR release of this plan (item 0.14).
export const PROTOCOL = 1;

const seq = z.number().int().positive();
const clientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/); // as normalizeClientId accepts it today (server/src/config-sync.ts:34-36)
const majorMinor = z.string().regex(/^\d{8}\.\d+$/); // the server's MAJOR.MINOR, e.g. 20260718.1 (docs/release.md)

// The query of GET /api/sync (04 §4.1). Query values arrive as strings.
export const ConnectQuery = z.object({
  protocol: z.coerce.number().int().positive(),
  client: clientId,
  epoch: z.string().max(64).optional(),
  after: z.coerce.number().int().nonnegative().optional()
});

export const Hello = z.object({
  t: z.literal('hello'),
  protocol: z.number().int().positive(), // a number, not PROTOCOL: a mismatch is handled, not a parse failure
  serverVersion: majorMinor,
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
  resumed: z.boolean(),
  server: z.string()
});

export const VrcFrame = z.object({ t: z.literal('vrc'), seq, raw: z.string() });

export const Observed = z.object({
  t: z.literal('observed'),
  seq,
  kind: z.enum([
    'user',
    'currentUser',
    'publicProfile',
    'group',
    'groupList',
    'notification',
    'hiddenFriendRequest',
    'notificationV2',
    'groupInstances'
  ]), // the kinds of 05 §5.2; favourites are not observed as objects
  items: z.array(z.unknown()),
  by: clientId.nullable(),
  catchUp: z.boolean().optional() // true when the server's own catch-up produced it; applied with alerts muted (04 §2)
});

export const RowSet = z.enum([
  'feed.gps',
  'feed.status',
  'feed.bio',
  'feed.avatar',
  'feed.onlineOffline',
  'gamelog.location',
  'gamelog.joinLeave',
  'gamelog.portalSpawn',
  'gamelog.videoPlay',
  'gamelog.resourceLoad',
  'gamelog.event',
  'gamelog.external'
]);

export const Row = z.object({
  t: z.literal('row'),
  seq,
  set: RowSet,
  rows: z.array(z.record(z.string(), z.unknown())).min(1)
});

export const Changed = z.object({
  t: z.literal('changed'),
  seq,
  set: z.enum(['friendLog', 'gamelog', 'tempAutoAccept']), // 05 §4; gamelog also after 06 §5.8 deletes a row
  by: clientId.nullable() // null when merged from more than one client (04 §2)
});

export const Notification = z.object({ t: z.literal('notification'), seq, json: z.unknown() });

// What the server did on the user's behalf (05 §7.6).
export const Notice = z.discriminatedUnion('kind', [
  z.object({
    t: z.literal('notice'),
    seq,
    kind: z.literal('toast'), // auto invite, auto decline, Auto Change Status, old-print clean-up
    level: z.enum(['info', 'success', 'warning', 'error']),
    text: z.string().max(500)
  }),
  z.object({
    t: z.literal('notice'),
    seq,
    kind: z.enum(['inventoryBundles', 'freeStoreItems']), // the dialogs of 05 §7.5
    items: z
      .array(z.object({ id: z.string() }).passthrough())
      .min(1)
      .max(500) // merged by id
  })
]);

export const Config = z.object({
  t: z.literal('config'),
  seq,
  key: z.string().max(256),
  value: z.unknown().optional(), // absent when removed, over 64 KiB, or savedCredentials (13 §4.3)
  removed: z.boolean(),
  version: z.number().int().nonnegative(), // the key's version after the write (05 §8); 0 before task 3.5, meaning unversioned and applied in seq order (04 §2)
  by: clientId.nullable()
});

// Sent to a live connection only in phase 2 (04 §4.3); removed with phase 3's PROTOCOL bump.
export const Resync = z.object({
  t: z.literal('resync'),
  reason: z.literal('pipeline')
});

export const Heartbeat = z.object({ t: z.literal('hb'), seq: z.number().int().nonnegative() });

// The settings snapshot (task 5.1, 05 §8.6): the reply to one RPC, not a stream message.
// Method: config.snapshot, no arguments (proposed; decision P5-D2). On the do-not-store list (§3).
// Every entry is built by server/src/rpc-access.ts's config read function, the one RPC reads,
// config messages and request.status replies use (04 §2.1, 13 §4.3).
const snapshotVersion = z.number().int().nonnegative(); // 0 for a key never versioned
export const ConfigSnapshot = z.object({
  keys: z.record(
    z.string().max(256), // lowercased, as services/config.js stores keys, without its 'config:' prefix; server-only keys are absent
    z.union([
      z.object({
        value: z.string().optional(), // the stored string, as getString reads it; absent over 64 KiB, fetched by RPC when read
        version: snapshotVersion
      }),
      z.object({ removed: z.literal(true), version: snapshotVersion }) // a tombstone (decision P5-D1, recommended)
    ])
  )
});

export const ServerMessage = z.union([
  Hello,
  VrcFrame,
  Observed,
  Row,
  Changed,
  Notification,
  Notice,
  Config,
  Resync,
  Heartbeat
]);
```

**The snapshot's entries.**

- **Stored strings.** `value` is the stored string, with the read rules applied: `savedCredentials` redacted (§3.3) and the read-only overrides (`enablePrimaryPassword` reads `'false'`). The config shim's typed reads turn it into what `ConfigRepository` returns, by its own rules: `getString` gives the default for a missing value or `'undefined'`, and `getObject` and `getArray` parse the JSON themselves, keep the raw string when it does not parse, and give the default unless the result is an object, or an array (`src/services/config.js:121-152`). A property test compares the shim's reads with `ConfigRepository`'s.
- **Removed keys** (open decision P5-D1, before task 5.1). Recommended: a key removed since it was written is listed as a tombstone with its version, so a client can tell it from a key it has never had, and a held `config` message older than the tombstone cannot bring the value back ([04](04-sync-channel.md) §7.1 step 3, §7.2). This needs `config_version` to keep a removed key's row (§4). The alternative is a sequence point: the snapshot carries the hub's `seq` at the time of the read, and the client drops held `config` messages at or below it.
- **`savedCredentials`** (open decision P5-D3, before the client half of task 5.1). Recommended: the snapshot carries the redacted copy, so scenario S36 compares a real value on every read path ([09](09-tests.md) §2), but the config shims never answer a read of it from the snapshot or any cache; every read goes to the server ([13](13-access-control.md) §4.2).
- **Method name.** `config.snapshot`, with no arguments, is the proposed name (open decision P5-D2). It is a `config` method, not a target of its own: [05](05-commit-gate.md) §8.1 rules out a settings target, and the `config` target already carries the session and access checks.

`by` is null when the server caused the message itself. `ServerMessage` is a plain union because `notice` has two shapes; a parser can still branch on `t` first.

A `4002` close carries its reason as JSON, within WebSocket's 123-byte limit:

```ts
export const ProtocolCloseReason = z.object({
  client: z.enum(['newer', 'older']),
  serverVersion: majorMinor
});
```

## 2. Device channel

Described in [06](06-device-channel.md) §1 and §2.

```ts
const n = z.number().int().positive();
const line = z.array(z.string()).min(3); // [file, dt, type, ...args]

export const DeviceEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('log'), n, replay: z.boolean(), item: line }),
  z.object({ kind: z.literal('notification-log'), n, item: line }),
  z.object({
    kind: z.literal('state'),
    n,
    at: z.iso.datetime(),
    initial: z.boolean(),
    gameRunning: z.boolean(),
    steamVRRunning: z.boolean()
  })
]);

export const DeviceHello = z.object({
  deviceId: z.uuid(),
  name: z.string().max(64),
  platform: z.enum(['windows', 'linux', 'macos']),
  stream: z.string().max(64),
  gameRunning: z.boolean(),
  steamVRRunning: z.boolean()
});

export const DeviceHelloReply = z
  .object({
    seat: z.boolean(),
    cursor: z.iso.datetime(),
    lastN: z.number().int().nonnegative(),
    nextN: n // the lowest number the reader may give its next new event; it numbers from max(nextN, highest n in its outbox + 1)
  })
  .refine((r) => r.nextN >= r.lastN + 1, { message: 'nextN must be at least lastN + 1' });

export const DeviceBatch = z.object({
  deviceId: z.uuid(),
  stream: z.string().max(64),
  first: n,
  gameRunning: z.boolean(), // the device's state now, on every batch
  steamVRRunning: z.boolean(),
  events: z.array(DeviceEvent).max(1000) // the reader sends at most 500 (06 §3); the server accepts up to 1,000
});

export const DeviceBatchReply = z.union([
  z.object({ acked: z.number().int().nonnegative(), wait: z.boolean().optional() }),
  z.object({ restart: z.literal(true) })
]);
```

The schema's cap of 1,000 events is the server's limit, not the reader's: the reader sends at most 500 per request ([06](06-device-channel.md) §3), so the two are not in conflict, and the server keeps headroom for a reader of a later release.

The events in a batch are numbered `first`, `first + 1`, and so on. The server refuses a batch whose numbers do not follow one another.

- **Numbering.** The reader numbers a new event from `max(nextN, highest n in its outbox + 1)`. `nextN` decides only when the outbox was lost: events still waiting in the outbox keep their numbers, and new ones follow them ([06](06-device-channel.md) §2.2).
- **One stream at a time.** The server processes each stream serially. A `hello` or batch that arrives while a batch of the same stream is being processed waits for it, then answers from the new `lastN`.
- **Overlap.** A batch with `first ≤ lastN` is not an error: the server skips the events it has already processed, processes the rest, and answers `acked`. This is the normal case after a retry of a request whose reply was lost.
- **`restart`.** The server answers `restart: true` only when it does not know the stream, or when `first > lastN + 1`, a gap that means it lost state. The reader then starts a new stream and carries its non-replayable events (`state` events and forwarded crash-relaunch lines) into it, sends `hello` again and replays the log lines from the cursor it returns ([06](06-device-channel.md) §2.2, §3).
- **Initial state after every `hello`.** After every successful `hello` the reader appends a `state` event with `initial: true` and the current game state. The server opens an idle session from a `hello` or batch with `gameRunning: true` once that device has caught up to its `lastN`, so a session that rule 1 closed reopens after a reconnect ([06](06-device-channel.md) §5.2).

`gameRunning` and `steamVRRunning` on a batch let the server correct its view of the device even from a batch it refuses with `wait`, or one that holds no `state` event ([06](06-device-channel.md) §5.4, §5.5).

Both device endpoints and the two device actions, "release seat" and "forget device", accept only a bearer-authenticated desktop session and read only the `Authorization` header; a cookie session is refused with 403 ([04](04-sync-channel.md) §8, [13](13-access-control.md) §4.8). Both actions are therefore offered by the desktop client only: a browser sees the seat and the devices in `/api/health` but can neither release the seat nor forget a device ([06](06-device-channel.md) §5.4, §5.5). Both are state-changing requests, with these routes:

| Route                           | Body           | Reply               |
| ------------------------------- | -------------- | ------------------- |
| `POST /api/device/hello`        | `DeviceHello`  | `DeviceHelloReply`  |
| `POST /api/device/events`       | `DeviceBatch`  | `DeviceBatchReply`  |
| `POST /api/device/release-seat` | `ReleaseSeat`  | `ReleaseSeatReply`  |
| `POST /api/device/forget`       | `ForgetDevice` | `ForgetDeviceReply` |

```ts
export const ReleaseSeat = z.object({ deviceId: z.uuid() }); // closes that device's session, stamped with the server's time
export const ReleaseSeatReply = z.object({ released: z.boolean() }); // false when the device held no seat

// Removes a device from the registry, within the cap of 16 devices per account (06 §5.5).
// A device that holds the seat is released first, as ReleaseSeat does.
export const ForgetDevice = z.object({ deviceId: z.uuid() });
export const ForgetDeviceReply = z.object({ forgotten: z.boolean() }); // false when the server did not know the device
```

## 3. RPC

Described in [04](04-sync-channel.md) §10 and [03](03-guarantees.md) §5. The request id travels in the `X-Vrcx-Request` header, next to the existing `X-Vrcx-Client`. A request with no `X-Vrcx-Request` is, as recommended for open decision P2-Q2, dispatched without being recorded, so it is neither deduplicated nor known to `request.status`.

Which methods a client may call on each target is defined in [13](13-access-control.md) §4, and its lists are the authority. The method lists are kept in one module in `shared/protocol`, because [08](08-structure-and-tooling.md) §2 lets `shared/protocol` import nothing but the schema library and lets clients import nothing from `server/`. The schema below and the server's enforcement module, `server/src/rpc-access.ts` ([13](13-access-control.md) §4.4.1), both import them, so the two cannot drift. The server module adds what a schema cannot hold: the server-only keys, the one config read function ([13](13-access-control.md) §4.3), the `savedCredentials` redaction, merge and placeholder substitution, `Execute`'s address policy ([13](13-access-control.md) §4.1), the `db` argument checks ([13](13-access-control.md) §4.4) and the do-not-store list, which includes `config.snapshot`. The `db` checks are the table-prefix rule for `initUserTables`, which SQLite cannot bind, and type checks on the arguments of `getAllUserStats`, `setFriendLogCurrentArray` and `getAvatarHistory`. Those three methods bind their values from the upstream patch `patches/security/parameterise-user-queries.patch` ([10](10-delivery-plan.md) §6.1); the type checks are a second layer that gives clear errors and still holds if an upstream sync drops the patch. The lists shown for the small targets are today's legitimate calls ([13](13-access-control.md) §3), for orientation.

```ts
import { DB_CLIENT_METHODS, CONFIG_METHODS, WEBAPI_METHODS } from './access.ts'; // shared/protocol/access.ts; enforced by server/src/rpc-access.ts (13 §4.4.1)

export const RequestId = z.uuid(); // X-Vrcx-Request; a header in any other form is refused with 400. No header: open decision P2-Q2 (04 §10)

const args = z.array(z.unknown()).max(32);
const call = <T extends string>(target: T, methods: readonly [string, ...string[]]) =>
  z.object({ target: z.literal(target), method: z.enum(methods), args });

export const RpcRequest = z.discriminatedUnion('target', [
  call('db', DB_CLIENT_METHODS), // the manifest's read, user and maintenance methods (05 §1); today rpc-db-policy.ts's deny-list; table prefix and argument types checked as 13 §4.4 says (0.1a); values bound by the upstream patch
  call('config', CONFIG_METHODS).extend({ base: z.number().int().nonnegative().optional() }), // init, remove, get/set of String … Array (13 §4.2), and snapshot from task 5.1 (§1); keys checked by the server; base: §3.2
  call('webapi', WEBAPI_METHODS), // ['Execute'] (13 §4.1); its URL rules are the server's
  call('update', ['getUpdateInfo']),
  call('usercache', ['get']),
  call('entitycache', ['get', 'getFresh']),
  call('apikeys', ['list', 'create', 'revoke']), // only with VRCX_API_ENABLED
  call('tempAutoAccept', ['get', 'setEnabled', 'setUserIds']), // task 3.4 (05 §7.4, 13 §4.4.1)
  call('request', ['status']) // task 2.7 (03 §5.1, 13 §4.4.1)
]);

export const RpcReply = z.union([
  z.object({ ok: z.literal(true), result: z.unknown().optional() }),
  z.object({
    ok: z.literal(false),
    error: z.string(),
    code: z
      .enum([
        'unknownOutcome', // a request to VRChat, or a write outside one transaction, was pending when the server stopped (03 §5)
        'doneNoBody', // done; the reply was marked do-not-store and cannot be shown again
        'bodyUnavailable', // done; the reply was over 64 KiB and is no longer in memory
        'idMismatch', // this id was used for a different call, or was declared not saved
        'notStarted', // the server is booting or shutting down; nothing ran (HTTP 503)
        'staleBase' // a whole-value setting written from an older version (05 §8.4)
      ])
      .optional(),
    status: z.number().int().optional(), // the stored HTTP status, with doneNoBody and bodyUnavailable
    current: z.object({ value: z.unknown(), version: z.number().int().nonnegative() }).optional() // with staleBase
  })
]);
```

`doneNoBody` and `bodyUnavailable` are failures to the caller, never an empty success, although the action happened. The link turns `bodyUnavailable` into a re-read with the call's read twin where it has one, and otherwise rejects and tells the user the change was saved ([03](03-guarantees.md) §5.2). None of the codes is retried.

### 3.1 Request status

```ts
// target 'request', method 'status', args [id, heldFor]
// heldFor: milliseconds since the link's first attempt, by its wall clock (03 §5.1)
export const RequestStatusArgs = z.tuple([RequestId, z.number().int().nonnegative()]);

export const RequestStatusReply = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('done'),
    ok: z.boolean(),
    status: z.number().int().optional(),
    error: z.string().optional()
  }),
  z.object({ state: z.literal('running') }),
  z.object({ state: z.literal('interrupted') }), // pending, no run in progress: a request to VRChat or a write outside one transaction
  z.object({ state: z.literal('none') }), // no record, and heldFor < 23 h, so none was pruned; the id is now refused if it arrives later
  z.object({ state: z.literal('expired') }) // no record, but heldFor >= 23 h: it may have been pruned; outcome unknown; the id is now refused
]);
```

The server answers from `rpc_request`, which keeps 24 hours. An id is a random UUID, so one client cannot guess another's. The meaning of each answer is in [03](03-guarantees.md) §5.1.

### 3.2 Settings change

The second draft's `SettingsPatch` (`{store, fields}`, applied with `store.$patch`) is gone, and with it the `settings` target. A settings change is the config write itself: one `config` RPC per change. The server commits the write, raises the key's version in the same transaction, and in the same request applies the key to its store field through the key-to-field table ([05](05-commit-gate.md) §8.1).

```ts
// target 'config', a write method (setString, setBool, setInt, setFloat, setObject, setArray, remove)
export const SettingsChange = z.object({
  key: z
    .string()
    .max(256)
    .refine((k) => !['__proto__', 'constructor', 'prototype'].includes(k)),
  value: z.unknown(), // checked against the key's type in the table; absent for remove
  base: z.number().int().nonnegative().optional() // the key's version the client's value came from; required for a whole-value key
});

// target 'config', a read method (getString, getBool, getInt, getFloat, getObject, getArray), from task 3.5
export const ConfigReadResult = z.object({
  value: z.unknown(), // what the getter returns today, built by rpc-access.ts's read function (13 §4.3)
  version: z.number().int().nonnegative() // 0 for a key never stored
});
```

- **Reads.** From task 3.5 a `config` read's `result` is `ConfigReadResult`. The config shim records `version` beside its cached value and returns only `value`, so the getters' signatures stay byte-identical. A client therefore has a version for every key it has read, and `base` is always available for a write ([04](04-sync-channel.md) §2).

- `key` and `value` travel as the write's arguments, `[key, value]`, as today. `base` is a field of the RPC request beside `args`, filled by the config shim from its cache, so `configRepository`'s signatures stay byte-identical (AGENTS.md §2, invariant 4).
- For a key in the table, the value's type is checked against the table, and `__proto__`, `constructor` and `prototype` are refused at every depth of an object or array value.
- For a whole-value key (`sharedFeedFilters`, `VRCX_autoAcceptInviteGroups`, `VRCX_autoAcceptInviteStatuses`, `VRCX_autoStateChangeGroups`, `VRCX_autoStateChangeInstanceTypes`, `VRCX_localFavoriteFriendsGroups`, `VRCX_trustColor`, `VRCX_sidebarFavoriteGroups`, `VRCX_trayDotRules`; [05](05-commit-gate.md) §8.4), `base` is required. A write with no `base`, or whose `base` is older than the server's version, is refused with `staleBase` and `current`. The client applies the current value to its cache and store field and shows it.
- A write whose value equals the stored value stores nothing, keeps the version and is not published ([04](04-sync-channel.md) §2.1). Its reply carries the unchanged version.
- The reply to an accepted write carries the key's version after it as `result.version`.
- A write to a key only the server writes ([05](05-commit-gate.md) §1.3) succeeds and stores nothing. A write to a server-only key is refused ([13](13-access-control.md) §4.2).

### 3.3 Redacted `savedCredentials`

What a client reads for `savedCredentials`, from every read path (an RPC read, a `config` message re-read, the snapshot). The snapshot carries it only so that every path can be compared (§1, decision P5-D3); a client never answers a read of it from the snapshot. The server builds it from an allow-list of fields, so a field it does not know is never copied ([13](13-access-control.md) §4.2). Enforced by `server/src/rpc-access.ts`; the schema is in `shared/protocol` for the tests.

```ts
// The fixed password a redacted entry carries when the server holds a password for it.
export const SAVED_PASSWORD_PLACEHOLDER = '__vrcx_headless_saved__';

const loginParams = z
  .object({
    username: z.string().optional(),
    password: z.union([z.literal(SAVED_PASSWORD_PLACEHOLDER), z.literal('')]), // never the stored password
    endpoint: z.string().optional(),
    websocket: z.string().optional()
  })
  .strict();

export const RedactedSavedCredentials = z.record(
  z.string(), // the entry's key: a user id, or a legacy name before migrateStoredUsers re-keys it
  z
    .object({
      user: z.unknown(), // the stored user object, as the Login page lists it
      loginParams: loginParams.optional(),
      loginParmas: loginParams.optional() // upstream's legacy typo field, redacted the same way
    })
    .strict() // no cookies, no other field
);
```

- **Placeholder.** An entry for which the server holds a usable password carries `SAVED_PASSWORD_PLACEHOLDER`; one without carries `''`. When `Execute` sends a request with Basic authentication (`auth/user`, the email 2FA resend) whose password is the placeholder, the server substitutes the stored password of the entry with that username whose endpoint has the request's origin, and sends the header only on hops at that origin. With no such entry nothing is sent and `Execute` fails with an error `relogin` does not treat as a wrong password ([13](13-access-control.md) §4.1). Relogin, the client's auto-login on a 401, `resendEmail2fa` and `clearCookiesTryLogin` work unchanged, and the password never reaches a client.
- **Write.** A written value is merged on the server by `user.id`, so `migrateStoredUsers` re-keying a legacy entry keeps its password. A placeholder or empty password keeps the stored one, a real password replaces it, and an entry missing from the written value is deleted ([13](13-access-control.md) §4.2). The config shims never cache `savedCredentials`: every read goes to the server, so a merged write leaves no stale copy.
- Scenario S43 ([09](09-tests.md) §2) checks that the stored password appears in no reply and no frame.

## 4. Fork-owned tables

The rows of the tables the plan adds. [07](07-database-worker.md) §7 lists them; the server creates them, as it creates `cookies` today, and they are expected schema differences for AGENTS.md §6.3. Column names are a sketch, as the schemas above are.

| Table                 | Row                                                                                                                                                                                                                                                                                     | Kept                                                                                              | Spec                                                                          |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `rpc_request`         | `id` (the request id), `digest` (SHA-256 of target, method and encoded arguments), `state` (`pending`, `done`, `refused`), `status` (HTTP status), `ok`, `reply` (null when not stored), `no_body` (`large` or `doNotStore` when `reply` is null), `created_at`                         | 24 hours; emptied in start-up safety copies                                                       | [03](03-guarantees.md) §5                                                     |
| `device`              | `id`, `name`, `platform`, last contact, `stream`, `last_n`, `next_n`, the cursor second, the hashes processed in that second with a count each, the replay context (location, the log file it came from, player list), whether a session is open, the MINOR that wrote the session flag | until forgotten (`POST /api/device/forget`, §2)                                                   | [06](06-device-channel.md) §2, §4, §5.1.1, §5.7; [10](10-delivery-plan.md) §5 |
| `device_dead_letter`  | `device_id`, `stream`, `n`, the line as received, `kind` (`threw` or `storage`), `error`, `attempts`, `created_at`                                                                                                                                                                      | 30 days                                                                                           | [03](03-guarantees.md) §4.1                                                   |
| `device_api_location` | the `id` and `created_at` of a game-log row the server stamped with its own clock, and `kind`: `apiLocation` for a `gamelog_location` row the API path wrote, `serverClose` for a "left" row of a session the server closed at its own time                                             | at least 24 hours; an `apiLocation` id also while any known device's cursor is older than its row | [06](06-device-channel.md) §2.1, §5.4, §5.8; [05](05-commit-gate.md) §3.1     |
| `config_version`      | `key` (lowercased, as stored), `version`; raised in the same transaction as each write that changes the key's value, a removal included                                                                                                                                                 | as long as the key, and after its removal, so the snapshot can list it as a tombstone (§1, P5-D1) | [05](05-commit-gate.md) §8.4; [04](04-sync-channel.md) §7.1                   |
| `revoked_session`     | `jti` (primary key), `exp` (the token's expiry); written when a session is revoked, read into memory at start-up                                                                                                                                                                        | until `exp`, then pruned                                                                          | [04](04-sync-channel.md) §8; [13](13-access-control.md) §4.7; task 0.4        |

`state` holds only what outlives a run: the record of a write the gateway wraps is written in the write's own transaction, so it is `done` or absent; a request to VRChat, and a write outside one transaction ([03](03-guarantees.md) §5), is `pending` until its reply. `running` in [§3.1](#31-request-status) comes from the server's memory. `refused` is written when `request.status` answers `none` or `expired`. A missing row means "never arrived" only for an id held less than 23 hours, the 24-hour lifetime less an hour for clock adjustments; past that, it answers `expired` ([03](03-guarantees.md) §5.1).
