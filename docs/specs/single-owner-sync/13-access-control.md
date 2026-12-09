# 13. Access control on the RPC channel

[README](README.md) · tasks 0.1 (0.1a to 0.1c), 0.2, 0.4 and 4.1 in [10-delivery-plan.md](10-delivery-plan.md) · scenarios S36, S37, S42, S43 and S44 in [09-tests.md](09-tests.md)

This document fixes a problem in today's code. It does not depend on the rest of the plan and is phase 0 work: 0.1a the bound-parameters patch, the table-prefix rule, the `db` type checks and the scan (§4.4), 0.1b the update repository (§4.6), 0.1c the allow-lists, the read function and the saved-password placeholder (§4.1 to §4.3), 0.2 the VRChat-host rule (§4.5) and 0.4 the request hardening, including the bearer-only `/api/session/refresh` (§4.7). Only the device-endpoint rule (§4.8) waits for the endpoints it guards, in task 4.1. Each of these items changes server code, so each ships as a MINOR release ([10](10-delivery-plan.md) §1). Their severity is low, as defence in depth (§1.3), so phase 0 orders them by dependency, not urgency. The rest of the plan relies on them: phase 3 publishes config writes to every client (05 §8), and that is only safe once secrets cannot be read or relayed.

Paths are relative to the repository root. Upstream paths are inside `vrcx/`.

## 1. The problem

`POST /api/rpc` (`server/src/http-server.ts:1013-1025`) runs `dispatchRpc` (`server/src/rpc.ts`) for any signed-in client. Only the `db` target filters methods (`server/src/rpc-db-policy.ts`), and it filters names, not arguments. The others pass any method name through:

| Target                                                        | What a signed-in client can do today                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webapi` → `globalThis.WebApi` (`server/src/shims/webapi.ts`) | Call `GetCookies` and receive the server's VRChat cookie jar (`webapi.ts:107-118`). `SetCookies` and `ClearCookies` replace or wipe it. `Execute` fetches any URL from the server, including loopback and private addresses.                                                                                                     |
| `config` → `configRepository`                                 | Read or write any key, including `VRCX_ServerSessionSecret` (mint 180-day session tokens that logout does not revoke), `VRCX_ServerTotpSecret` (replace the sign-in secret), `VRCX_ServerApiKeys` and `savedCredentials` (the VRChat password in plaintext unless a primary password is set; `vrcx/src/stores/auth.js:388-411`). |
| `db` → `database`                                             | Inject SQL through method arguments and read any table, `configs` and `cookies` included (§1.1).                                                                                                                                                                                                                                 |

There are other paths to the same data:

- **The `/api/stream` config relay.** It sends every config write to every other client with its value inline when the value is 64 KiB or less (`server/src/config-sync.ts:59-69`). Every client launch rewrites `savedCredentials` (`App.vue:85` → `auth.js:419-428`), so the stored passwords go to every connected client.
- **The VRChat session token.** `GET <endpoint>/auth` through `Execute` returns `{ok, token}` (`vrcx/src/services/websocket.js:47-55`), so every client sees it. Each call can also rotate the token the server's own pipeline uses (`client-desktop/shims/pipeline-relay.ts:14-21`).
- **Caches poisoned from another host.** The user and entity caches classify a proxied response by its URL path, not its host (`server/src/user-cache.ts:116-141`, `server/src/entity-cache.ts:158-180`). A client can fetch a crafted page from any host and have it stored as a VRChat user, which the public API then serves. The Discord-id table is filled the same way, from any host's response (`server/src/shims/webapi.ts:232-235` → `server/src/discord-ids.ts:115-125`, served by `server/src/public-api-routes.ts:8`).
- **The update repository** (§1.2).

The desktop main process forwards any target and method from the renderer (`overlay/src-electron/serverConnection.js:984-1012`). So the server must enforce all of this.

Today this is "a signed-in client can take over the server's VRChat account, its sign-in and every desktop that updates from it", not "anyone can". Everyone who can sign in is the account's owner, so the risk is script running in a client reaching further than the page it runs in (§1.3). The fix brings the RPC channel in line with AGENTS.md §1: "Credentials never reach a client".

### 1.1 SQL injection through the `db` target

The facade builds some SQL text from its arguments:

- `initUserTables(userId)` sets the module-wide table prefix from its argument, stripping only `-` and `_`, and sets `dbVars.userId` to the argument as it comes (`vrcx/src/services/database/index.js:61-67`). It sets both before it runs any statement, so they stay even when the statement fails. Every per-user query interpolates the prefix, for example `SELECT * FROM ${dbVars.userPrefix}_friend_log_current` (`friendLogCurrent.js:16`), and `getGameLogByLocation` quotes `dbVars.userId` (`gameLog.js:622`).
- `getAllUserStats(userIds, displayNames)` quotes each user id without escaping it (`gameLog.js:477-497`). The display names are escaped.
- `setFriendLogCurrentArray(inputData)` escapes the three string fields but interpolates `friendNumber` as it comes (`friendLogCurrent.js:32-52`, the value at `:47`).
- `getAvatarHistory(currentUserId, limit)` quotes `currentUserId` without escaping it and puts `limit` into its `LIMIT` clause as it comes (`avatarFavorites.js:75-94`, the SQL at `:92`).
- `deleteGameLogInstance(input)` puts `input.events.join(',')` unquoted into a `DELETE` (`gameLog.js:1595-1604`, the SQL at `:1597`), so a crafted entry can widen the delete to every join and leave row, or add a subquery. Its only caller is the Previous Instances dialog.
- `lookupNotificationDatabase` puts `maxEntries` into its `LIMIT` (`notifications.js:68`). `limitDbArguments` already clamps it over RPC, but it is still an argument in SQL text.

`rpc.ts:131-139` applies only `refuseDbMethod` (transactions, migrations, table rewrites) and `limitDbArguments` (row limits). The server's own wrappers of `initUserTables` (`server/src/seen-avatars.ts:204-205`, `server/src/entity-cache-backfill.ts:396-397`) do not check the argument either.

- A client sends `db.initUserTables('configs /*')`, then `db.getFriendLogCurrent()`. The server runs `SELECT * FROM configs /*_friend_log_current`; SQLite accepts the unterminated comment, and the reply is every config row: the session and TOTP secrets, the API key records and `savedCredentials`. With `'cookies /*'` the reply is the VRChat cookie jar.
- `db.getAllUserStats(["x') UNION SELECT key,value,0,0,'',0 FROM configs /*"], [])` returns the same rows without changing any state. `getAvatarHistory` with a crafted `currentUserId` or `limit` does the same through a `UNION`.
- The first call also repoints the server's own data layer at the injected prefix, so its own reads and writes fail or go to the wrong tables. A plain `initUserTables('usr_<another account>')` switches the server to that account's tables.

This defeats every other rule in this document, so task 0.1a fixes it (§4.4), in three layers: the value sites are rewritten with bound parameters, the table prefix comes only from a user id the server confirms, and the RPC target type-checks the arguments as well.

### 1.2 The update repository

`VRCX_forkUpdateRepo` is an ordinary config key that any client can set (Settings → Fork Update, `overlay/src/stores/vrcxUpdaterFork.js:57,80,106`). Unless the operator sets `VRCX_UPDATE_REPO`, the server uses it to answer `/api/update-info` and the `update` RPC (`resolveRepo`, `server/src/update-release.ts:87-105`), and to choose which web bundle it installs and serves to every client (`server/src/web-bundle.ts:549`). The SHA-256 check uses a digest from that same release, so it proves nothing about where a file came from.

The desktop is reached the same way. Its updater reads `GET /api/update-info` before any window exists (`overlay/src-electron/forkUpdater.js:295`) and installs the answer with no confirmation click (the comment at `forkUpdater.js:124-127`). Its download guard honours a custom repository whenever the server connection is https or loopback (`overlay/src-electron/updateDownloadGuard.js:18-21`), which is the recommended TLS deployment. Windows builds are self-signed (`docs/release.md`), so nothing else checks the installer.

So a client that writes `VRCX_forkUpdateRepo = 'attacker/repo'` makes every desktop download and install the attacker's `.exe` or AppImage at its next launch: native code on each desktop, not only a hostile web bundle.

### 1.3 Threat model

Every caller of `/api/rpc` is signed in, by TOTP, single sign-on or the desktop's bearer token, and is the account's owner. The fork has no second user to protect the owner from. The other ways in are closed today:

- **Another site.** The session cookie is `SameSite=Strict` (`server/src/http-server.ts:304`), so a page on another origin cannot make the browser send it. Task 0.4 adds the `Origin` and content-type rule as a second layer (§4.7).
- **Injected markup.** Vue escapes the text it renders, and nothing in `vrcx/src` or `overlay/src` uses `v-html`, so a hostile VRChat, avatar-provider or translation response cannot run script in a client by its content.
- **Local mode.** A desktop in local mode is upstream's app with its own database and has no RPC channel at all (AGENTS.md §1).

So the issues in §1 matter only if something already runs script in a client: a compromised npm dependency in the client bundle, or a hostile web bundle. Then the page could read the server's secrets (§1.1, the `config` target) and take over its VRChat session, and through the update repository (§1.2) reach native code on every desktop that updates from the server. Without such a script, the owner can already do all of this from their own machine.

**Severity: low, as defence in depth.** The fixes stay in phase 0 because they are small, they are cheap to test, and phase 3's publishing of config writes (05 §8) assumes them. They are not shipped ahead of other phase-0 work: phase 0 orders them by dependency ([10](10-delivery-plan.md) §2). The bound-parameters patch (§4.4) is offered upstream as a plain security fix, since upstream's own desktop app runs the same queries.

## 2. Rule

Enforce it in `dispatchRpc`, not in `WebApiShim` or `configRepository`. The server's own in-process callers (upstream's stores, `session.ts`, `http-auth.ts`) call those objects directly and keep full access. Only calls arriving over `/api/rpc` are restricted. Where a rule needs the shim's help (the scheme and token-route checks and the saved-password substitution of §4.1, which act per redirect hop), `dispatchRpc` passes a per-call RPC policy to `Execute`; an in-process call passes none.

Every target gets an explicit method allow-list. A method that is not listed is refused with `Unknown RPC method`, the same error a misspelt method gets today. That error tells a caller nothing it can use. A method that is listed may also validate its arguments (§4.4).

Every value a client reads from config, by any path, comes from one read function in `server/src/rpc-access.ts` (§4.3).

## 3. What clients use today

Every RPC call in the fork's client code was traced (both shim sets, `overlay/`, every `webApiService` call site in `vrcx/src`). A restriction must keep every row below working.

| Target        | Methods clients call                                                                                                                                                                             | Source                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| `db`          | facade methods, minus those `rpc-db-policy.ts` already refuses                                                                                                                                   | `client-web/shims/database.ts:124-126`, desktop twin                                |
| `config`      | `remove`, `getString`/`setString`, `getBool`/`setBool`, `getInt`/`setInt`, `getFloat`/`setFloat`, `getObject`/`setObject`, `getArray`/`setArray`. `init` is a no-op in the client and never sent | `client-web/shims/config.ts:60,116,131`, `client-desktop/shims/config.ts:36,92,104` |
| `webapi`      | `Execute` only                                                                                                                                                                                   | `client-web/shims/webapi-target.ts:35`, `client-desktop/shims/webapi-target.ts:21`  |
| `update`      | `getUpdateInfo`                                                                                                                                                                                  | `client-desktop/shims/update-service.ts:19`                                         |
| `usercache`   | `get`                                                                                                                                                                                            | the cache-target shims                                                              |
| `entitycache` | `get`, `getFresh`                                                                                                                                                                                | the cache-target shims                                                              |
| `apikeys`     | `list`, `create`, `revoke`                                                                                                                                                                       | `overlay/src/components/HeadlessApiKeysDialog.vue:129,190`                          |

**`initUserTables` is a client call.** Each client runs it with its own user id after login (`vrcx/src/stores/auth.js:870`). When the server's stores are not yet signed in, that call is what sets the server's table prefix today. §4.4 keeps it working.

**Cookie methods are never sent.** Both client shims answer `GetCookies`, `SetCookies` and `ClearCookies` locally, with `''` and no-ops (`client-web/shims/webapi-target.ts:40-44`; the desktop shim matches). Upstream calls these at:

- login, 2FA email resend, `clearCookiesTryLogin` (`auth.js:218,234,575`);
- `updateStoredUser` (`:405`), `relogin` (`:487`);
- logout (`coordinators/authCoordinator.js:43`);
- QR login (`views/Login/components/QrLogin.vue:45`).

All of them stop at the client shim. Refusing the methods on the server changes nothing a client sees. The comment at `server/src/rpc.ts:24`, which says they are proxied, is stale.

**Calls that send the saved password.** A client logs in to VRChat with a Basic `Authorization` header it builds from the saved password: `authLogin` (`auth.js:785-805`), called from `relogin` (`:484-556`). These reach `relogin`:

- clicking a saved account on the Login page;
- auto-login at start-up and on a 401 "Missing Credentials" (`services/request.js:141-144` → `coordinators/authAutoLoginCoordinator.js:53`);
- `resendEmail2fa` (`auth.js:230-241`, from `:751`);
- `clearCookiesTryLogin` after a wrong TOTP or email code (`auth.js:217-228`, from `:683`, `:722`).

§4.2 keeps every one of them working without sending the password to the client.

**Hosts `Execute` is asked to fetch.** All external requests in `vrcx/src` and `overlay/src` go through `webApiService.execute`.

| Host                                                                               | Call site                                                                                                                           | Set by the user                                                                                |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| VRChat API, `AppDebug.endpointDomain` (default `https://api.vrchat.cloud/api/1`)   | `services/request.js:25` and every API call; group calendar `.ics` (`views/Tools/components/GroupCalendarEventDetails.vue:100-105`) | yes: custom endpoint (`VRCX_enableCustomEndpoint`, `savedCredentials[*].loginParams.endpoint`) |
| Image URLs in the full-screen preview (VRChat file API, CDNs, provider thumbnails) | `components/FullscreenImagePreview.vue:310,329`                                                                                     | effectively any                                                                                |
| Avatar search providers (default `https://api.avtrdb.com/...`)                     | `coordinators/avatarCoordinator.js:347,427,474`                                                                                     | yes: `VRCX_avatarRemoteDatabaseProviderList`. May be a LAN host                                |
| `www.googleapis.com` (YouTube)                                                     | `stores/settings/advanced.js:668`                                                                                                   | key only                                                                                       |
| `translation.googleapis.com`, `api.deepl.com`, `api-free.deepl.com`                | `advanced.js:725,761`                                                                                                               | key only                                                                                       |
| OpenAI-compatible endpoint and its `/models`                                       | `advanced.js:816,382`                                                                                                               | yes: `VRCX_translationAPIEndpoint`. May be a LAN or localhost model                            |
| `status.vrchat.com`                                                                | `stores/vrcStatus.js:45,77`                                                                                                         | no                                                                                             |
| `api0.vrcx.app`                                                                    | `stores/vrcxUpdater.js:347,428`; error-report DSN (`plugins/sentry.js:29-30`)                                                       | no                                                                                             |
| upload URLs                                                                        | `coordinators/imageUploadCoordinator.js:137,158`                                                                                    | already refused (`shims/webapi.ts:33,80-87`)                                                   |

A strict host allow-list would break the image preview, avatar providers and custom endpoints. Several user-set hosts may be on the LAN or on localhost, and some are used before they are saved: Settings' "Fetch models" asks the unsaved form's endpoint (`views/Settings/dialogs/TranslationApiDialog.vue:306-316`), and a custom VRChat endpoint lives in `AppDebug` until a saved login stores it (`auth.js:585-588`). So `Execute` keeps no host or address list for clients: it fetches any `http:` or `https:` URL (§4.1, decision 0a-R5).

**Config keys clients must keep:**

- `lastUserLoggedIn` (read `auth.js:126,193`; written `:410`; removed `authCoordinator.js:45`). This is how a login done in a client reaches the server's restore loop (`server/src/session.ts:196-216`).
- `VRCX_forkUpdateRepo`, readable; writable only where the operator allows it (§4.6).
- `VRCX_translationAPIKey` and `VRCX_youtubeAPIKey`, which the client needs to build requests.
- The settings keys behind about 540 call sites.
- `savedCredentials`, as described in §4.2.

## 4. Design

### 4.1 `webapi` (task 0.1c)

- **Methods:** `Execute` only. `GetCookies`, `SetCookies`, `ClearCookies`, `ExecuteJson` and anything else are refused. `ExecuteJson` has no RPC caller: the desktop's version is local and wraps `Execute` (`client-desktop/shims/webapi-target.ts:36-39`).
- **What `Execute` fetches for a client:**
  - `http:` and `https:` URLs only, checked on every redirect hop, which the shim follows by hand (`server/src/shims/webapi.ts`). Any other scheme returns `Item1: -1` with "Refused: only http and https URLs may be fetched for a client".
  - Upload flags refused here as well as in the shim.
  - A `Cookie` header the client sends is dropped, in any letter case. The jar is the only source of cookies, and upstream never sends one.
  - **No address policy** (decision 0a-R5, [10](10-delivery-plan.md) §8). A client's `Execute` may reach any host the server can reach, LAN and loopback included, through the global `fetch`, as the server's own calls do; `undici` is not a server dependency. A host or address check would break the user-set hosts of §3, and checking addresses was judged likely to cause problems with proxies and unusual networks for little benefit, since every caller is the signed-in owner. An operator who needs outbound limits sets them on the network or the proxy. Open question 0a-R3, how such a check would behave behind `HTTPS_PROXY`, is moot.
- **The VRChat cookie jar** is sent only to hosts it matches by domain. This already holds (tough-cookie, checked on every hop); a test pins it. A login request leaves some of its cookies out (below).
- **VRChat's pipeline token route** (`GET <VRChat endpoint>/auth`) is answered by the server with `{ ok: true, token: 'headless' }` and never forwarded. Upstream sends it as `request('auth')` against the client's own `AppDebug.endpointDomain` (`vrcx/src/services/websocket.js:47`), which a custom endpoint can make differ from the server's. So the route is a URL whose path is the server's `${AppDebug.endpointDomain}/auth` at that endpoint's origin, or `/api/1/auth` on any host. Paths are compared after normalising them as a server would route them: percent-encoding decoded once, dot segments resolved, case folded, repeated and trailing slashes dropped, so `/api/1/auth/`, `/api/1/%61uth`, `/API/1/AUTH` and `/api/1//auth` all match.
  - A `GET` whose first URL is the route is answered locally.
  - Any other request that reaches the route, by a redirect on a later hop or with another method, is refused with `Item1: -1`, never fetched.
  - Clients only append the token to `/api/stream/?auth=`, which the server ignores (`server/src/http-server.ts:685-711`, `client-web/bootstrap.ts:26-32`). Nothing breaks, the VRChat session token stops reaching clients, and clients stop rotating the server's pipeline token. The answer is the same before and after the sync channel (04).
- **The saved-password placeholder** (§4.2). For an RPC call, when a request's `Authorization` header is `Basic` and its password is the placeholder, `Execute` substitutes the stored password before sending:
  - The header is decoded as upstream builds it: base64 of `encodeURIComponent(username):encodeURIComponent(password)` (`auth.js:787`). The placeholder is unchanged by `encodeURIComponent`.
  - The stored entry is the one whose `loginParams.username` equals the decoded username and whose endpoint's origin equals the request's origin (an empty endpoint means `https://api.vrchat.cloud`). The header is rebuilt with that entry's password, encoded the same way.
  - The substituted header is sent only on hops at that origin. A redirect that leaves it drops the header.
  - With no matching entry, no stored password, or the primary password on in the server's database, nothing is sent and `Execute` returns `Item1: -1` with "No saved password for this account on the server". That error does not contain "Invalid Username/Email or Password" and has no status 401, so `relogin` does not delete the saved login (`auth.js:545-551`).
  - Any other Basic header is sent as it comes. This covers a password typed on the Login page.
- **Which cookies a login carries.** VRChat answers `auth/user` from the `auth` cookie and ignores the Basic header when one is sent, so with the jar's session attached a login would land in whichever account the jar holds, and adding or switching an account would not work.
  - A login with the placeholder goes without the jar's `auth` cookie unless the server's session is already that entry's account at that origin. The device's `twoFactorAuth` cookie stays, as it does for upstream's saved-account login.
  - A `GET auth/user` with a typed password goes without the jar's `auth` and `twoFactorAuth` cookies, as upstream clears its cookies before a login.
  - The jar keeps whatever session the answer sets, as it does for the server's own login, so a client's login switches the server's account (§4.2 "Another saved account").
- **Limit:** a signed-in client can still reach LAN hosts, loopback ports and cloud metadata addresses through the server. This is accepted: every client is the owner (§1.3), and the rules above are not a privilege boundary between signed-in clients.

### 4.2 `config` (task 0.1c)

- **Methods:** `init`, `remove`, and `get`/`set` for `String`, `Bool`, `Int`, `Float`, `Object` and `Array`.
- **Keys** are normalised before any check with `String(key).toLowerCase()`, the same transform `configRepository` uses (`vrcx/src/services/config.js:6-8`). A case variant or an array key cannot slip past.
- **Reads** go through the read function of §4.3. From task 3.5 a read reply carries `{ value, version }`, and the client shim records the version for the write's `base` ([05](05-commit-gate.md) §8.4).

**Server-only keys.** A read returns the caller's default argument, as for a missing key. A write or `remove` is refused.

| Key                                 | Owner                             |
| ----------------------------------- | --------------------------------- |
| `VRCX_ServerSessionSecret`          | `server/src/http-auth.ts:60`      |
| `VRCX_ServerTotpSecret`             | `http-auth.ts:59`                 |
| `VRCX_ServerApiKeys`                | `server/src/api-keys.ts:27`       |
| `VRCXHeadless_ActivitySessionRules` | `server/src/activity-cache.ts:25` |
| `seen_avatars_backfill_cursor`      | `server/src/seen-avatars.ts:27`   |

The first three are already listed as `SERVER_OWNED_CONFIG_KEYS` in `server/src/db-import.ts:37`. The list moves to one module that both places use, plus a test that every config key the server writes is either on it or deliberately shared.

**Read-only for clients:**

- `VRCX_databaseVersion`. The client's write at `vrcx/src/stores/vrcx.js:200` runs only after a client-side migration, which the server already refuses (`rpc-db-policy.ts:33-38`).
- `enablePrimaryPassword`, which reads `false` in headless mode. The server cannot prompt for a primary password, and with the flag on it already refuses unattended login (`coordinators/authAutoLoginCoordinator.js:31-35`). With redaction a client has nothing to encrypt, and a headless client offers no way to turn the flag on; an overlay test holds that. If the flag is already on in a database at upgrade, the server logs it at start; from task 2.8, which adds `/api/health`, health shows it too. The stored ciphertext is kept and never sent.
- `VRCX_forkUpdateRepo`, unless the operator sets `VRCX_ALLOW_CLIENT_UPDATE_REPO=1` (§4.6).

**What a write to a read-only key returns (decision 0a-R4, [10](10-delivery-plan.md) §8).** Upstream writes `enablePrimaryPassword` without awaiting it (`vrcx/src/stores/settings/advanced.js:230`), so an error reply becomes an unhandled rejection in the client. So a write to `enablePrimaryPassword` or `VRCX_databaseVersion` replies ok, stores nothing and is logged once per key at `warn`; the client shims never cache these keys, as for `savedCredentials`, so the next read returns the server's value. A write to `VRCX_forkUpdateRepo` is refused with an error, because the overlay awaits it and shows the refusal (§4.6), unless the operator sets `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`.

**`savedCredentials`:**

- **Read: a redacted copy built from an allow-list.** Each entry keeps only `user`, `loginParams.username`, `loginParams.endpoint` and `loginParams.websocket`. An entry still using upstream's old `loginParmas` field (`auth.js:140-144`) is read from that field and returned as `loginParams`. Everything else, `cookies` included, is left out. `loginParams.password` is a fixed placeholder, `__vrcx_headless_saved__`, for every entry with a stored password, the primary password on or off, and `''` for one with none. An empty password would send upstream's `relogin` down the cookie path, whose 401 deletes the saved login (`auth.js:545-551`); with the primary password on, a login with the placeholder fails with "No saved password for this account on the server" instead (§4.1), which keeps it. The Login page still lists saved accounts (`views/Login/Login.vue:126-145`) and auto-login still reads its endpoint (`auth.js:195-198`).
- **The placeholder logs in on the server.** A client's `relogin` sees a non-empty password and calls `authLogin`, whose request the server completes with the stored password (§4.1). The password never reaches a client, and these work as they do today: clicking a saved account, auto-login at start-up and on a 401, `resendEmail2fa` and `clearCookiesTryLogin`.
- **Write: merged on the server**, never replaced, matching entries by `user.id`, not by their key in the object:
  - An incoming entry whose password is the placeholder or empty keeps the stored password only while the entry's username and endpoint origin are unchanged. Otherwise the stored password is dropped, so it is never sent to a new host or as another login. This covers `migrateStoredUsers` on every launch (`auth.js:419-428`), which re-keys legacy name-keyed entries to the user id: the merge finds the stored entry by `user.id` under its old key and moves it with its password.
  - Any other password replaces the stored one, as upstream does. This is a new login with "save credentials" (`auth.js:788-797`), which is how the server gets a password for unattended re-login. The server does not check it against a login.
  - Incoming `cookies` are ignored, and the stored cookies are kept. A client's copy has none, and its `getCookies` returns `''`.
  - A stored entry whose `user.id` is in no incoming entry is deleted (the Login page's remove button, `Login.vue:282`; `deleteSavedLogin`, `auth.js:561-569`).
  - Where a legacy name-keyed entry and an id-keyed one name the same user, the id-keyed one is the stored entry, as `migrateStoredUsers` keeps it. An entry without a `user.id` is matched by its key.
  - Only `setString` is allowed on the key, and a value that is not a JSON object is refused; upstream writes it only with `setString` (`auth.js:158,408,428,569`).
  - The stored value is written back in upstream's shape, with `loginParams`; an entry read from `loginParmas` is stored under `loginParams` from then on.
- **The client shims never cache `savedCredentials`** (nor `enablePrimaryPassword` and `VRCX_databaseVersion`). Neither `#written` nor `#variants` (`client-web/shims/config.ts:111-132`, `client-desktop/shims/config.ts:87-105`) holds it, so every read asks the server. A merged write therefore cannot leave a client holding a value the server did not store, and the next write is built from the server's copy.
- **Another saved account.** When the server is signed in as account A and a client clicks saved account B, the placeholder logs the server in as B, as upstream's app would with the saved password: the login goes without the jar's `auth` cookie (§4.1), VRChat answers for B, and the server's VRChat session becomes B's for every client. It is not refused and not a 401. Adding an account with a typed password while signed in as another works the same way.
- **What a client can still change.** A signed-in client can change which account or endpoint the saved logins use: save a login at any endpoint, change an entry's endpoint or websocket, or put another account under a key, as upstream allows. The server's own session restore follows the last saved login (`server/src/session.ts`), so it goes where the client pointed it. This is accepted (decision 0a-R6): every client is the owner (§1.3), and the stored password and cookies never reach a client, and the password never goes to a new host, because a move drops it.

### 4.3 One read path for config (task 0.1c)

`server/src/rpc-access.ts` exports one function that turns a stored config value into what a client may see: server-only keys are left out (a getter returns the caller's default), `savedCredentials` is redacted as §4.2 says, and the read-only overrides apply (`enablePrimaryPassword` reads `false`). Every path that sends a config value to a client uses it:

- the `config` getters over `/api/rpc`;
- the `/api/stream` relay of config writes;
- the settings snapshot a client gets at connect (task 5.1, [05](05-commit-gate.md) §8.6, appendix B `ConfigSnapshot`);
- a `request.status` reply that repeats a stored config reply (§4.4.1), from phase 2.

In phase 0 only the first two exist, so S36 checks the getters and the relay then; the `request.status` path joins it in phase 2 and the snapshot in task 5.1, and each must call the same function.

`config-sync.ts` never relays a server-only key. It relays `savedCredentials` without `value`, so clients re-read the redacted copy. From phase 3 this becomes the publishing allow-list (05 §8): server-originated writes are published only for keys on the list.

### 4.4 Other targets

- **`db`:** the method policy of `rpc-db-policy.ts` stays (it refuses transactions, migrations and table rewrites). Task 0.1a closes the routes of §1.1 in three layers.
  - **Bound parameters, in a new upstream patch.** `patches/security/parameterise-user-queries.patch` (a new topic folder, `security`; [10](10-delivery-plan.md) §6.1) rewrites the value sites with bound parameters. It changes no signature and no result. It is offered upstream as a plain security fix; if upstream takes it, the patch drops at the next sync. The sites:
    - `getAvatarHistory(currentUserId, limit)` (`avatarFavorites.js:75-94`) binds `@currentUserId` and `@limit`; SQLite binds a `LIMIT` value;
    - `setFriendLogCurrentArray(inputData)` (`friendLogCurrent.js:32-52`) binds every column of its multi-row `VALUES` with numbered placeholders (`@u0, @d0, @t0, @n0, @u1, …`), replacing the hand-made `''` escaping;
    - `getAllUserStats(userIds, displayNames)` (`gameLog.js:477-497`) builds its two `IN` lists from `@id0…` and `@name0…`, one per element;
    - `deleteGameLogInstance(input)` (`gameLog.js:1595-1604`) builds `id IN (@e0, @e1, …)`, one per event id;
    - `lookupNotificationDatabase` binds `@maxEntries` (`notifications.js:68`).
  - **The table prefix comes only from a confirmed user id.** SQLite does not bind identifiers, so the prefix that `initUserTables` builds cannot be a parameter. Over RPC, **`initUserTables(userId)`** runs only when `userId` is a well-formed user id (`usr_` and a UUID, or VRChat's legacy 10-character id of letters and digits) and the server confirms it: it equals the server's `currentUser.id`, or it is the id the server's own VRChat `auth/user` call, made once with the server's cookie jar, returns. Otherwise it is a no-op that returns ok and is logged, so a client's ordinary call after login (§3) never fails. The `auth/user` call gives up after 10 seconds, so a hung VRChat cannot hold the reply. The second case covers a client that logged in first, before the server's stores signed in, and a client that has just switched the server's jar to another saved account (§4.2 "Another saved account"), while `currentUser.id` still names the old one; it costs one VRChat request, at most once per client login. A client that is signed in can only be signed in as the jar's user, because its login went through the same jar. The same rule covers `dbVars.userId`, which `initUserTables` sets beside the prefix.
  - **Type checks in the RPC target**, as a second layer: they give a clear error, and they still hold after a sync that drops the patch. They live in `rpc-db-policy.ts`, beside its size clamps, and move into each method's manifest entry in task 3.1 (appendix A §8):
    - `getAllUserStats`: both arguments arrays; every id a user id, as above; every display name a string;
    - `setFriendLogCurrentArray`: an array, every `friendNumber` an integer. Its one caller, `initFriendLog` (`vrcx/src/stores/friend.js:892`), passes 0. From task 3.1 the method is `event` and a client cannot call it (appendix A §1);
    - `getAvatarHistory`: `currentUserId` a user id; `limit` is clamped like the other size arguments (`limitDbArguments`), not refused, and a missing `limit`, or one that is not a number, keeps the default of 100;
    - `deleteGameLogInstance`: `input.events` an array of integers.
  - **A fail-closed contract scan.** It parses every `vrcx/src/services/database/*.js` method and finds each `${…}` that lands in SQL text. Its rule is: **no method argument may reach SQL text except through the table prefix.** Every span must fall in one of these classes, each listed in a reviewed table in the test:
    - a constant: a literal, or a local fragment the method builds only from literals and bound parameters' names;
    - `dbVars` (the table prefix, `dbVars.userId` and the size settings), which only the rule above and the clamps set;
    - a bound parameter's name: a template that only builds the name of a `@parameter` or a list of such names, such as `activityV2.js:350-356` and the `IN` lists the patch adds;
    - a value the method escapes itself: existing upstream code that quotes a value and doubles every `'` (`notifications.js:33-45`, `friendLogHistory.js:66,90`, `gameLog.js:737`, `mutualGraph.js:61-178`). This class is allowed only where the argument cannot come from a client unchecked: the escape is complete for a quoted string, and the method throws on, or skips, anything that is not a string. Any other escaped value is parameterised in the patch too.
  - **What the scan skips.** A template that cannot reach SQL text: the value of a `@`-named property (a bound value), an element-access key, an argument to `console.*`, and a `const` template whose every read is a bound parameter's value. Arguments used only that way get no entry in the table, so a later unbound `${argument}` in the same method still fails. The scan sees template literals only; SQL built by `+` concatenation is outside it.
  - **What fails the scan.** A span in no class, naming the file and line, and a table entry that matched nothing. So an upstream sync that adds a new `${argument}` fails CI until the patch binds it. The scan also fails closed when it finds no spans.
  - The facade has no raw-SQL method, so with these layers no argument reaches the `configs` or `cookies` tables. Phase 3's manifest becomes the method allow-list.
- **`update`:** takes only `force` (`rpc.ts:50-66`). Its answer follows §4.6.
- **`usercache` and `entitycache`:** the getters validate their ids (`entity-cache.ts:219,239`, `user-cache.ts:164`). The write side changes under §4.5.
- **`apikeys`:** gated on `apiEnabled`; `list` strips hashes (`api-keys.ts:148-149`). The plaintext key `create` returns is never stored in `rpc_request` (03 §5).

### 4.4.1 Targets added by the plan

The plan adds three targets. Each gets its allow-list in the same module, `server/src/rpc-access.ts`. The method-name lists (`DB_CLIENT_METHODS`, `CONFIG_METHODS`, `WEBAPI_METHODS` and the rest) are plain data: until task 2.1 they live in `rpc-access.ts`, and from 2.1 in `shared/protocol/access.ts`, which both `rpc-access.ts` and appendix B's schemas import, so neither repeats them ([08](08-structure-and-tooling.md) §2):

- `tempAutoAccept` (phase 3): `get`, `setEnabled`, `setUserIds`.
- `request` (phase 2): `status(id, heldFor)`, which answers from `rpc_request` (03 §5). A stored config reply is what the read function of §4.3 returned, so `status` repeats nothing a getter would not.
- `db` (phase 3): the manifest's `read`, `user` and `maintenance` methods, and the by-argument methods subject to their rule (appendix A §1; [05](05-commit-gate.md) §1), with the table-prefix rule and type checks of §4.4. The list is built from the facade the server actually runs, so it includes the methods the fork adds: those its patches add to `src/services/database` and those the server attaches at start, such as `getSeenAvatarsByOwner` (`server/src/seen-avatars.ts:233`).

Replies that must never be stored in `rpc_request` (`apikeys.create`, any reply carrying a credential) are listed in the same module.

### 4.5 The VRChat-host rule (task 0.2)

A response updates the user cache, the entity cache, the Discord-id table or (from phase 3) REST observation only if:

- its final URL's origin is the VRChat API origin the server itself is signed in to;
- no redirect left that origin.

Today the shim's `#observe` passes the original request options, so the caches see the request URL, not the URL after redirects. `#send` is changed to return the final URL, and `Execute` passes it and its origin to the observers, which check them before looking at the path. `recordFromResponseBody` moves from `#readBody` (`shims/webapi.ts:232-235`), where it sees every host's response, into `#observe` behind the same check. A crafted page on another host can no longer be stored as a VRChat user, give a user a Discord id the public API then serves, or be turned into feed rows.

### 4.6 The update repository (task 0.1b)

- **The server's update answers** (`/api/update-info`, the `update` RPC) **and its web-bundle installs** use only the default repository or `VRCX_UPDATE_REPO`, an environment variable the operator sets. `resolveRepo` no longer reads `VRCX_forkUpdateRepo`.
- **A client write to `VRCX_forkUpdateRepo` is refused** (§4.2). Both answers report `repoLocked: true`, so Settings → Fork Update shows the repository field locked to the server's repository (`overlay/src/stores/vrcxUpdaterFork.js:239-243`), as it does today under `VRCX_UPDATE_REPO`.
- **Settings learns the lock before it writes** (decision 0a-R9). The desktop client asks the server which repository is in effect and whether it is locked when the store loads, and again before a write if that failed. While it is locked the field shows the server's repository, not an ignored stored one, and nothing is written; Settings' watcher also refreshes the field when the lock arrives, so a repository typed before then is replaced. A write is sent only for a repository that differs from the one in effect, so Check Now with an unchanged field writes nothing and runs the check. A write refused anyway makes `setForkUpdateRepo` (`vrcxUpdaterFork.js`) restore the field and show the server's refusal as an error toast (an overlay change).
- **An operator who wants today's behaviour** sets `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`. Then the key is writable and the server uses a stored value for its answers and its bundle installs, as it does today.
- A value already stored at upgrade is kept and ignored. The server logs it at start, naming the value and the two environment variables; from task 2.8, which adds `/api/health`, health shows it too.
- **The client shims drop a refused write from their cache.** Today `#set` records the value in `#written` before the RPC (`client-web/shims/config.ts:124-132`, desktop twin), so a refused write would leave the refused value cached in that client. On a rejected write the shim removes the key and rethrows.
- The desktop updater's own guard (`overlay/src-electron/updateDownloadGuard.js`) is unchanged. It now receives only the default or the operator's repository.

**Behaviour change:** a user who set a custom repository in Settings must set `VRCX_UPDATE_REPO` on the server instead, for both the web client and the desktops. The release notes say so, and [12](12-today-and-after.md) records it.

### 4.7 Request hardening (task 0.4)

- **Origin and content type** (decision 0a-R7). Every cookie-authenticated request that is not a `GET` (or `HEAD`) needs a same-origin check and, where it has a body, `Content-Type: application/json`. This covers `POST /api/rpc`, `POST /api/keys` and `DELETE /api/keys/{id}` (`server/src/http-server.ts:807-836`, the delete at `:830`), `/api/web/session/refresh` (`:966`), `/api/logout`, and socket upgrades. Requests with a bearer token, which is how the desktop authenticates, are exempt: a browser does not attach them across origins. The check:
  1. When the browser sends `Sec-Fetch-Site`, it decides alone: `same-origin` passes, anything else is refused, whatever `Origin` says. The browser computes it from the page and the URL fetched, and a page cannot set it, so it stays right behind a TLS-terminating proxy that keeps `Host` but not the scheme (Caddy's default without `--trust-proxy`) and behind a development proxy that rewrites `Host`.
  2. Otherwise `Origin` must equal the expected origin below.
  3. A request with neither is refused.

  Browsers send `Sec-Fetch-Site` only to HTTPS and `localhost` origins, so plain-HTTP access from another machine falls back to `Origin`.

- **What `Origin` is compared with**, in that fallback:
  1. `VRCX_PUBLIC_ORIGIN`, when the operator sets it (for example `https://vrcx.example.org`);
  2. otherwise, under `trustProxy` (`--trust-proxy` or `VRCX_SERVER_TRUST_PROXY=1`), the origin built from `X-Forwarded-Proto` and `X-Forwarded-Host`;
  3. otherwise the request's own scheme and `Host`.

  Today `trustProxy` honours only `X-Forwarded-Proto` (`http-server.ts:530-532`). Only a plain-HTTP setup behind a reverse proxy that rewrites `Host` (nginx's default `proxy_set_header Host $proxy_host`) needs more: there the browser sends no `Sec-Fetch-Site`, and a Host-only comparison would refuse every request, so `server/README.md` tells such operators to set `VRCX_PUBLIC_ORIGIN` or forward `X-Forwarded-Host` under `trustProxy`.

- **`PUT /api/import` is bearer-only.** It is the desktop's one-time upload of its local database (`server/src/http-server.ts:985`), a streamed `application/octet-stream` body that the content-type rule would refuse. Its only caller sends `Authorization: Bearer` (`overlay/src-electron/headlessTransfer.js:86-95`), so the route reads only that header, like `/api/session/refresh` below, and a cookie session gets 401. A web page therefore cannot replace the server's database.
- **`POST /api/session/refresh` is bearer-only.** It returns the new token in its body (`http-server.ts:949-957`) but reads the session with `readSessionToken`, which accepts the cookie too (`server/src/http-auth.ts:242-248`), so today a browser can trade its cookie for a bearer token. It is a live exposure, so the fix is in this task, not with the device endpoints: the route reads only the `Authorization` header. The browser keeps `/api/web/session/refresh`, which never returns the token. §4.8 relies on this.
- **Sockets end with their session.** Sockets are tagged with their session's `jti` and expiry, and closed with code 4005 when the session is revoked (logout) or expires.
- **A refresh moves the sockets; it does not close them.** Each browser tab's launch calls `/api/web/session/refresh` (`client-web/bootstrap.ts:336`), which revokes the old session and sets the new cookie for every tab of that browser (`http-server.ts:966-975`). Closing the old session's sockets would close every other open tab's stream, and upstream treats any close other than 1000 or 1001 as unexpected (`vrcx/src/services/websocket.js:98`): its reconnect runs the full friends and notifications refresh (01 §3, "The Refresh burst"). So when a refresh replaces session A with B, the sockets tagged A are re-tagged B, with B's expiry. This gives nothing away: whoever holds A can refresh it anyway. Logout and expiry still close.
- **Tabs refreshing together get one session** (decision 0a-R8). Two tabs opened together both refresh the cookie they share, and the second would present a token the first had just revoked. So for 30 seconds after a refresh, refreshing the old token again returns the same new token, while that token is still live; after the window, or once the new token has logged out, it gets 401. The cost: a copy of the old token can fetch the new one for those 30 seconds. It is accepted so that tabs refreshing together, and a desktop retrying after a lost response, keep their session. The same holds for `/api/session/refresh`.
- **Logout wins a race with a refresh.** Revocation and its listeners run before anything is awaited, and a second revocation of the same token does nothing. A logout with a token that a refresh replaced inside the window also ends the new session, so whichever arrives first, the session does not outlive the logout.
- **How clients react to 4005.** In phase 0 they have no special handling: upstream's reconnect opens a new socket with the browser's current cookie, or the desktop's current token. If that session has ended too, the upgrade and every RPC get 401, and the client shows errors until it is reloaded, as after a logout today; a reloaded browser shows the sign-in page. From phase 2 the sync link treats 4005 as signed out and does not reconnect on that session: the browser returns to the sign-in page and the desktop to its server-connection gate ([04](04-sync-channel.md) §2 lists the code).
- **Revocations survive a restart.** Today they are an in-memory set (`server/src/http-auth.ts:73-74`) that a restart clears. They move to a fork table `revoked_session (jti TEXT PRIMARY KEY, exp INTEGER)`, written by `destroySession`, read into the in-memory set before the server accepts any request, and pruned of rows whose `exp` has passed.
- **A database import keeps them.** `db-import.ts` already carries the server-owned config keys into an imported database (`SERVER_OWNED_CONFIG_KEYS`, `server/src/db-import.ts:37`); it copies the `revoked_session` rows the same way, in one transaction with the config keys, or an import would revive revoked tokens.
- **The expected schema differences.** `revoked_session` joins the server-created tables in AGENTS.md §6.3's `sqlite_schema` comparison.

### 4.8 Device endpoints (task 4.1)

`POST /api/device/hello`, `POST /api/device/events` ([06](06-device-channel.md) §2) and the "release seat" action ([06](06-device-channel.md) §5.4) accept only a session presented as `Authorization: Bearer`, which is how the desktop authenticates. A session presented as a cookie, which is how the browser client authenticates, is refused with 403. A web page therefore cannot register devices, take the seat or inject game-log lines.

This only holds if a browser cannot turn its cookie into a bearer token. Today it can, through `POST /api/session/refresh`; task 0.4 closes that, so the route reads only the `Authorization` header (§4.7). The device endpoints read only that header too, from task 4.1, and a test there checks again that `/api/session/refresh` refuses a cookie.

The "release seat" action is offered by the desktop client. A browser can see the seat in `/api/health` but cannot release it.

## 5. What stays the same for users

- Sign-in, logout, QR login, 2FA and email resend.
- The saved-accounts list, clicking a saved account, auto-login (at start-up and when the VRChat session lapses), deleting a saved account, adding an account while signed in as another, and saving a login at a custom endpoint.
- Every VRChat request, image preview, avatar search (including a LAN provider), translation (including a LAN or localhost model, and "Fetch models" before Save), YouTube lookup, VRChat status, the upstream changelog.
- All settings, the API key dialog, update checks.
- A browser on HTTPS or `localhost`, directly or behind a proxy, including a TLS-terminating proxy that keeps `Host` and `pnpm run dev-web`: `Sec-Fetch-Site` answers the origin check, with no setting (§4.7).

What changes:

- **Clicking a saved account other than the server's current one** signs the server in as that account, for every client, as upstream's app does with the saved password (§4.2).
- **Primary password** reads as off in headless mode, where it never worked. A saved login whose password is encrypted stays listed, and clicking it fails with "No saved password for this account on the server" instead of deleting it.
- **A client-set update repository** no longer controls the server's update answers, the web bundle it installs or what desktops install. The operator sets `VRCX_UPDATE_REPO`, or opts back in with `VRCX_ALLOW_CLIENT_UPDATE_REPO=1` (§4.6). Settings shows the server's repository, locked.
- **Plain-HTTP access through a reverse proxy that rewrites `Host`** needs `VRCX_PUBLIC_ORIGIN`, or `X-Forwarded-Host` under `trustProxy` (§4.7).
- **Two tabs opened together** keep one session instead of sending the second to the sign-in form (§4.7).

## 6. Tests

These are in `server/test/rpc.test.ts` unless noted.

**`webapi`:**

- Each refused method returns `Unknown RPC method`: `GetCookies`, `SetCookies`, `ClearCookies`, `ExecuteJson`, `constructor`.
- `Execute` (`server/test/webapi-shim.test.ts` for the per-hop rules):
  - refuses a non-http scheme, at the first hop and after a redirect;
  - answers the token route locally, for the server's endpoint and for an `/api/1/auth` path on another host, and for each variant spelling (`/api/1/auth/`, `/api/1/%61uth`, `/API/1/AUTH`, `/api/1//auth`);
  - refuses a hop that reaches the token route after a redirect, and a non-`GET` to it, without fetching it;
  - drops a `Cookie` header the client sends, in any letter case;
  - refuses upload flags;
  - sends the jar only to hosts it matches: a redirect to another domain carries no `Cookie`.
- The saved-password placeholder (S43, `server/test/webapi-shim.test.ts`):
  - a Basic header with the placeholder to the entry's origin is sent with the stored password;
  - the same header to another origin is refused with "No saved password for this account on the server", and after a redirect off the origin the next hop carries no `Authorization`;
  - with no matching entry, or the primary password on, nothing is sent and the error is not one `relogin` deletes a saved login for;
  - a typed Basic header is sent unchanged, and an in-process `Execute` without a policy is unchanged;
  - a typed-password `auth/user` login goes without the jar's `auth` and `twoFactorAuth` cookies; a placeholder login for another account goes without `auth` and keeps `twoFactorAuth`; a placeholder login for the jar's own account keeps both; the jar keeps the session the answer sets;
  - `relogin`, auto-login on a 401, `resendEmail2fa`, a click on another saved account and adding an account with a typed password succeed through upstream's auth store (`overlay/src/stores/__tests__/auth.fork.test.js`), and the stored password appears in no RPC reply, relay frame or log line.

**`config`:**

- Each server-only key, in mixed case and as an array key:
  - `get` returns the default;
  - `set` and `remove` are refused.
- `VRCX_databaseVersion` and `enablePrimaryPassword` are read-only: a write replies ok and stores nothing (0a-R4, §4.2). `VRCX_forkUpdateRepo` is refused, and writable with `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`.
- A refused write leaves nothing cached in either client shim: the next read asks the server.
- Methods outside the list are refused.

**`savedCredentials`** (`server/test/saved-credentials.test.ts`):

- A read is built from the allow-list: no `cookies`, no other fields, the placeholder for every stored password (the primary password on or off), and a `loginParmas` entry returned as `loginParams` without its password.
- A write with the placeholder or an empty password keeps the stored password while the username and endpoint origin are unchanged, and drops it when either changes; the stored cookies are kept either way.
- A typed password replaces the stored one.
- An entry whose `user.id` is missing from the write is deleted.
- A legacy name-keyed entry and an id-keyed one for the same user: the id-keyed one is kept.
- `migrateStoredUsers` run against the redacted copy of a store with legacy name-keyed entries keeps every password, under the user-id keys.
- A non-object value, and any setter but `setString`, are refused.
- A headless client cannot turn the primary password on (`overlay/src/stores/__tests__/primaryPasswordHeadless.fork.test.js`).
- The client shims send every `savedCredentials` read to the server. These shim tests, for both shims, go in a new `server/test/client-config-shim.test.ts`: Vitest collects only `server/**/*.{test,spec}.ts` (`server/vitest.config.ts:24`), so a test beside the shim would never run.

**One read path:** the relay gives the same value as a getter, for a server-only key, `savedCredentials` and `enablePrimaryPassword` (S36). The `request.status` reply joins the test in phase 2 and the settings snapshot in task 5.1 (§4.3).

**Relay** (`server/test/config-sync.test.ts`): a server-only key sends no frame; `savedCredentials` sends a frame with no `value`.

**`db`** (S42):

- `initUserTables` with SQL, with an id the server's jar does not confirm, or with a malformed id leaves the table prefix and `dbVars.userId` unchanged and returns ok; with the signed-in id it runs. With the server's stores not yet signed in, or with the jar switched to another saved account, it runs with the id the fake VRChat's `auth/user` returns for the server's jar, and with no other. A legacy 10-character id is accepted, and 9 or 11 characters are not.
- `getAllUserStats` with a non-id or a non-array, `setFriendLogCurrentArray` with a `friendNumber` that is not an integer, `getAvatarHistory` with a `currentUserId` that is not a user id, and `deleteGameLogInstance` with an event id that is not an integer, are refused; `getAvatarHistory`'s `limit` is clamped.
- Called directly on the patched facade, past the RPC type checks, the S42 payloads against `getAllUserStats`, `setFriendLogCurrentArray`, `getAvatarHistory` and `deleteGameLogInstance` on a real database return no `configs` or `cookies` row and change no other table: the bound parameters hold on their own.
- The contract scan of §4.4 passes on the patched facade, and fails on a fixture method that puts an argument into SQL text, on a fixture that uses a bound-only argument unbound as well, and on a stale entry in its reviewed table.

**Update repository** (S44, `server/test/update-release.test.ts`): a client write to `VRCX_forkUpdateRepo` is refused; with a value already stored, `/api/update-info` and the `update` RPC answer from the default repository with `repoLocked: true`, and the web-bundle check installs nothing from the stored repository; with `VRCX_UPDATE_REPO` they use that. In the overlay, Settings' real System tab replaces a typed repository with the server's once the lock arrives, and Check Now with an unchanged field writes nothing and runs the check.

**Caches:** a response from another host, or one redirected off the VRChat origin, is not stored (`user-cache`, `entity-cache`, `discord-ids`).

**End to end** (`server/test/http-server.test.ts`):

- A secret read over `/api/rpc` returns the default, and no stream frame is sent.
- A POST with a foreign `Origin` is refused, and a bearer POST is not; likewise `POST /api/keys`, `DELETE /api/keys/{id}` and `/api/web/session/refresh`.
- `Sec-Fetch-Site: same-origin` passes whatever `Origin` says (the TLS-terminating proxy and dev-proxy cases), and `cross-site` is refused even with a matching `Origin`.
- With no `Sec-Fetch-Site` and `VRCX_PUBLIC_ORIGIN` set, an `Origin` equal to it is accepted behind a proxy that rewrites `Host`; under `trustProxy`, `X-Forwarded-Host` is used.
- A revoked session's socket is closed with 4005, and the session stays revoked after a restart and after a database import. An expired session's socket is closed too.
- After `/api/web/session/refresh` from A to B, a socket opened with A stays open and is closed when B is revoked.
- A second refresh of A within 30 seconds returns B; after the window, or once B has logged out, it gets 401. A logout with A inside the window ends B.
- `/api/session/refresh` and `PUT /api/import` refuse a cookie session and accept a bearer one (task 0.4).
- The device endpoints and the release-seat action refuse a cookie session and accept a bearer one (task 4.1).

**No regressions:**

- Every row of §3 has a test that calls it over `/api/rpc` and succeeds: scenario S36.
- The existing `http-server.test.ts` cases that read `lastUserLoggedIn`, `api-keys.test.ts` and `rpc-seam-contract.test.ts` pass unchanged.

**Contract test:** the list of methods the client shims send is checked against the server's allow-lists, so a shim gaining a method fails CI until it is allowed.

## 7. Documentation

- The `rpc.ts` header comment.
- The AGENTS.md §4 "VRChat HTTP" row. §1's "VRChat REST (undici + tough-cookie)" stays as it is: the global `fetch` is Node's bundled undici, and no `undici` dependency is added (§4.1).
- `config-sync.ts:9-10`, which, like AGENTS.md, mentions a "device-local allowlist" that does not exist.
- `server/README.md`: `VRCX_UPDATE_REPO`, `VRCX_ALLOW_CLIENT_UPDATE_REPO` and `VRCX_PUBLIC_ORIGIN`; its security note "`/api/rpc` exposes the full `database`/`configRepository` surface", which stops being true; that clients never see the stored password, and that a signed-in client can still change which account or endpoint the saved logins use; that `Execute` has no address policy, so outbound limits belong on the network or proxy; and the 30-second refresh window and its cost.
- `server/README.md` "Behind a reverse proxy": `Sec-Fetch-Site` answers the origin check over HTTPS and on `localhost`, and only plain-HTTP access through a proxy that rewrites `Host` needs `VRCX_PUBLIC_ORIGIN` or forwarded headers.
- The `http-auth.ts` header comment on logout revocation being in memory only.
- `patches/README.md`: the new `security` topic and its patch, `parameterise-user-queries.patch`, whose message records that it is offered upstream and drops if upstream takes it.
- AGENTS.md §6.2: a new `${…}` in `src/services/database/` that reaches SQL text fails the contract scan; bind it in the `security` patch. §6.3: `revoked_session` joins the server-created tables.
