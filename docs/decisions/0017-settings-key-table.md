---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# Apply settings on the server from the config writes it commits, through a key-to-field table

## Context and Problem Statement

Settings stores cannot be re-read: their initialisers are private. Every setter assigns a ref and then writes one config key, and that write already reaches the server over the `config` RPC. The design of [commit gate](../architecture/commit-gate.md#settings) applies a setting on the server from the config write it has just committed, through a fork-owned table that maps each key to the store fields its initialiser assigns, with the setter's side effect.

Does that table apply settings on the server without side effects: no config write at a client's start-up beyond upstream's own init-time writes, the database and the server's store fields equal under concurrent changes, a key feeding several fields updating all of them, runtime fields never sent, the cache-clear schedule following its key, and every watcher on a settings field decided? This is spike SP2 (its criteria in the spec's testing plan and commit gate).

## Considered Options

- The whole table: every key each settings initialiser reads, plus the fields outside the settings stores that drive the server's work
- The fallback: narrow the table to the keys that pass, and list the rest as needing a restart

## Decision Outcome

Not taken yet. Proposed: the whole table, less one key that needs a restart, provisionally. Every criterion passed for single-field and field-set rows; the rows that need an apply function were not applied in the trial, so for them the settings criterion is untested, and they go to the final verification pass. Awaiting the owner's approval.

The draft table is `shared/protocol/settings-keys.ts`: 157 rows from `initGeneralSettings`, `initAppearanceSettings` (with `getThemeMode`), `initAdvancedSettings`, `initNotificationsSettings` with `initSharedFeedFilters`, `initDiscordPresenceSettings`, `initTrayDotSettings`, `initWristOverlaySettings`, the photon store's and the avatar provider store's init, `vrcxStore.init` and the updater's init. Every other key upstream stores is on the exclusion list with its reason (old keys a migration removes, keys read only where they are used, per-install, per-process and account data, a view's own state), or on the needs-a-restart list. A scan of every `configRepository` call in `vrcx/src`, with the keys held in constants and options followed by hand, leaves no key unclassified. Nothing reads it yet.

**Needs a restart:** `VRCX_enableCustomEndpoint`. The auth store reads it once at init, and changing the server's VRChat endpoint under a live session is not safe.

### Results

A throwaway preload for `serve` wrapped the server's `configRepository` setters: after a write from a client caller (`currentCaller()`), it re-read the key with the row's getter and default, parsed it, assigned the row's fields on the server's stores and ran the row's effect. Two web headless clients ran against it on the harness (the preload and its run are not merged). The start-up check is merged as `server/test/scenarios/settings-startup-writes.integration.test.ts`.

| Criterion                                                    | Result                                                                     | Evidence                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Start-up sends nothing beyond the listed init-time writes    | **pass**                                                                   | The merged scenario: every one-off migration on the list is seeded, and the first client makes each of them and only listed writes; the second makes no migration, and each of its other writes stores the value already stored (or removes a key that is not stored). Removing any entry from the list fails it.              |
| Two clients changing settings at once: database equals store | **pass for single-field and field-set rows; apply-function rows untested** | Nine concurrent writes to `VRCX_autoAcceptInviteRequests` from both clients, plus toggles and values in the general, appearance, advanced, wrist-overlay and Discord stores at the same time: for each key the stored value parsed with the row's rule equalled the server's field. No row with an apply function was written. |
| A key feeding several fields updates all of them             | **pass**                                                                   | `VRCX_sidebarSortMethods` set `sidebarSortMethods` and `sidebarSortMethod1` to `sidebarSortMethod3` on the server.                                                                                                                                                                                                             |
| Runtime fields are never sent or applied                     | **pass**                                                                   | Setting `isDarkMode` and `TTSvoices` in a client sent no config RPC; only table keys assign a field.                                                                                                                                                                                                                           |
| `clearVRCXCacheFrequency` reschedules the cache check        | **pass**                                                                   | Before the write the server's loop never cleared its cache; after a client wrote `4`, the server cleared it three times in six seconds.                                                                                                                                                                                        |
| Every watcher on a settings field is listed and decided      | **pass**                                                                   | A scan of `watch(` in `src/stores/**` finds three upstream watchers and one of the fork's (below). Turning `inventoryBundleNotifications` off then on in a client made the server send two inventory requests to the fake VRChat, none while off.                                                                              |

### Init-time writes

What a client writes at start-up with nobody changing anything. The scenario fails on a write that is not here.

- Every start, with the stored value: `VRCX_tablePageSize` (`setTablePageSize` in the appearance initialiser), the remove of the old `VRCX_navWidth`, `VRCX_photonLobbyTimeoutThreshold` and `VRCX_photonOverlayMessageTimeout` (the photon store's init goes through its setters), `VRCX_feedTableFilters`, `VRCX_feedTableVIPFilter` and `VRCX_feedTableExcludedUsers` (the feed table lookup at sign-in), `lastUserLoggedIn`.
- Every start, with the process's own value: `VRCX_branch` (from the build) and `VRCX_lastVRCXVersion`.
- The account's data: `savedCredentials` (the server merges it) and `VRCX_currentUserGroups_<user>`.
- One-off migrations, each seeded in the scenario: the `VRCX_trustColor` reset to the defaults; the `sharedFeedFilters` alarm section with the remove of `VRCX_queueReadyAlarm`; `VRCX_tableDensity` when unset; `VRCX_fontFamily` when not a known font; the remove of the old config copy of `VRCX_CloseToTray`; the merge of the old `orderFriendGroup*` and `orderFriendsGroupStatus` keys into `VRCX_sidebarSortMethods`; `VRCX_id` when unset; and the move of the old `VRCX_avatarRemoteDatabaseProvider` into `VRCX_avatarRemoteDatabaseProviderList`.

### Watchers

| Field                                                        | Watcher                                                                                     | Decision                                                                                                                                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `inventoryBundleNotifications`, `freeStoreItemNotifications` | `checkInventoryBundles`, `checkFreeStoreItems` (`src/stores/notification/index.js:164-184`) | The server runs them when it applies the field, as [commit gate → The key table](../architecture/commit-gate.md#the-key-table) decides; seen sending the request in the trial. |
| `sidebarSortMethods`                                         | `rebuildSortedFriends` (`src/stores/friend.js:369-374`)                                     | Runs on the server, local work only; ran without error in the trial.                                                                                                           |
| `trayDotSettings.rules` (the fork's)                         | `updateTrayIconNotify` (`src/stores/ui.js:381`)                                             | Client only: the ui store is aliased on the server, so it does nothing there.                                                                                                  |

### Consequences

- Good, because a setting changes on the server with no new RPC and no `$patch` of store state. The trial found no single-field or field-set row the server cannot apply; one key needs a restart, and the apply-function rows are not yet shown.
- Bad, because the table has to follow every upstream settings change; the contract tests planned for it catch a new key, default or watcher at the next sync.
- For config versions and stale-write refusal:
  - Equal-value writes must change nothing, and that includes a `remove` of a key that is not stored: every client rewrites `VRCX_tablePageSize` and removes `VRCX_navWidth` at every start. The settings apply must run only when the stored value changed; the trial applied `VRCX_tablePageSize` four times for two client starts.
  - `VRCX_branch` and `VRCX_lastVRCXVersion` differ between processes (a desktop on another build, the server), so equal-value suppression does not stop them. They are not settings: keep them off the publish allow-list.
- For the settings applied on the server:
  - The type check must parse the stored string, not trust the setter's name: `VRCX_clearVRCXCacheFrequency`, `VRCX_notificationTTSVoice` and `VRCX_notificationTimeout` are numbers written with `setString`, and `setNotificationOpacity` writes a fraction with `setInt` to a key read with `getFloat`.
  - The trial re-read each key after its write, which kept the store equal to the database only because statements run in order. Applying the value committed in the same request is simpler and does not depend on that.
  - Apply functions are needed for `VRCX_ThemeMode`, `VRCX_appLanguage`, `VRCX_tablePageSize` (its setter writes the key again, so the clamp is copied), `VRCX_tableDensity` with `VRCX_compactTableMode`, `VRCX_trustColor` (reset at start), the two font keys, `sharedFeedFilters`, `VRCX_autoUpdateVRCX`, the photon timeouts (their computed setters write the key again), `VRCX_photonEventTypeFilter`, the two chatbox blacklists and `VRCX_avatarRemoteDatabaseProviderList`. The trial applied single fields, the sidebar field set and the effects, not these functions.
  - **Final verification pass:** apply each of these functions on the server from a client's write, with two clients writing at once, and check the database equals the server's fields. Until then the settings criterion is untested for them; if one fails, its key joins the needs-a-restart list.
  - Rows beyond the spec's list of fields outside the settings stores: `VRCX_maxTableSize_v2` and `VRCX_searchLimit` (`database.setMaxTableSize`, `setSearchTableSize`), `VRCX_ThemeMode` (`getThemeMode`), the fork's `VRCX_trayDotRules`, the photon options and the avatar provider list.
  - `VRCX_autoUpdateVRCX` and `VRCX_branch` have no effect on the server: it has no updater, so the updater's init pins `autoUpdateVRCX` to `Off` and the update check never runs. `VRCX_autoUpdateVRCX` stays a row for clients; `VRCX_branch` is on the exclusion list.
- For the settings applied live on clients:
  - The rows marked `clientReload` restyle or reload the page (theme, language, table density, trust colours, status indicators, fonts) and keep the reload prompt.
  - `VRCX_StartAtWindowsStartup`, `VRCX_startWithSteamVR` and the app-launcher keys have native effects on the machine that ran the setter. Applied from outside, they would change another desktop's start-up registration; assign the field there and leave the native call to that desktop's next start, where upstream reconciles it.
  - The desktop headless client's RPCs go through its fake preload and are not in `rpcCalls()`, so the scenario uses two web clients. The two-client live case should do the same, or the harness should record the desktop's RPCs.

## More Information

- The plan names the scenario `settings-startup-writes.test.ts`; it boots `serve`, so it is `.integration.test.ts` and runs with the other scenarios.
- The draft table's `parse.default` holds the initialiser's literal, or the name of the upstream constant it passes (`TRUST_COLOR_DEFAULTS`, `sharedFeedFiltersDefaults`); `parse.rule` gives what the initialiser does beyond the getter, in its words.
