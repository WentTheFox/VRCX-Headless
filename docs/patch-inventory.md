## 5. Patch inventory

> Every fork edit to an upstream-owned file (`src/**`, `Dotnet/**`, `src-electron/**`, build config), per invariant 6 in `AGENTS.md`. This file is the index; the entries live in [`docs/patch-inventory/`](patch-inventory/), one file per topic.

Each entry is one bullet, `- <files>: <change> <why it is not an alias>`, with a sub-bullet holding the **anchor**: text to search for in the upstream file to find where the edit sits.

The fork's English strings live in `src/localization/fork/en.json`, laid over upstream's `en.json` at load time ([fork-hooks](patch-inventory/fork-hooks.md)). Entries that say `en.json` gained or lost a key mean that overlay. Add new strings there, never to upstream's `en.json`.

## Resolving a sync conflict

1. Find the conflicted file in the **path index** below and open only the topic file(s) it points to.
2. Search that file for the path: a file can appear in several entries, and in several topic files.
3. Re-apply each entry's change at its anchor, and update the entry if the code moved.

A conflicting file with no entry should have no fork edit: take upstream's version (for `src/services/database/**` and `src/services/config.js`, a conflict means invariant 1 was broken).

## Adding an entry

1. Pick the topic whose **Add an entry here when** line fits. Match on _why_ the edit exists, not on which file it touches.
2. Append an entry in the shape above, with a `(YYYY-MM-DD)` date in the change. One entry per logical change; it may list several files.
3. Add every upstream-owned file it touches to the **path index**, sorted.
4. If no topic fits, create `docs/patch-inventory/<slug>.md` by copying another topic's header and add it to the list below. Don't let `other-features.md` grow.
5. Fork-owned new files need no entry; mention one only as part of an edit to an upstream file.

## Topics

- [`build-packaging-ci.md`](patch-inventory/build-packaging-ci.md): Build, packaging, CI and dependencies (20 entries)
- [`upstream-test-fixes.md`](patch-inventory/upstream-test-fixes.md): Upstream test and format fixes (6 entries)
- [`split-seams.md`](patch-inventory/split-seams.md): Client/server split seams (16 entries)
- [`branding-and-versioning.md`](patch-inventory/branding-and-versioning.md): Fork branding and version display (4 entries)
- [`updater.md`](patch-inventory/updater.md): Fork updater and self-update (8 entries)
- [`windows-native-dotnet.md`](patch-inventory/windows-native-dotnet.md): Windows native support in the Electron client (`Dotnet/**`) (8 entries)
- [`startup-and-host-os.md`](patch-inventory/startup-and-host-os.md): Startup, SteamVR launch and host-OS gating (12 entries)
- [`notifications.md`](patch-inventory/notifications.md): Notifications, tray dots and auto-accept (7 entries)
- [`friends-and-users.md`](patch-inventory/friends-and-users.md): Friends, friend log, sidebar and user/avatar lookups (8 entries)
- [`current-instance.md`](patch-inventory/current-instance.md): Current Instance page and shared instance card (4 entries)
- [`other-features.md`](patch-inventory/other-features.md): Other fork features and fixes (6 entries)
- [`activity.md`](patch-inventory/activity.md): Activity tab sessions, caches and counting (2 entries)
- [`fork-hooks.md`](patch-inventory/fork-hooks.md): Hooks that load fork modules into upstream files (5 entries)

## Path index

- `__tests__/vrcBackup.test.js`: [other-features]
- `.github/actions/build-electron/action.yaml`: [build-packaging-ci]
- `.github/workflows/ci.yaml`: [build-packaging-ci], [windows-native-dotnet]
- `.github/workflows/github_actions.yml`: [build-packaging-ci]
- `.gitignore`: [build-packaging-ci], [windows-native-dotnet]
- `AppApiElectron.cs`: [windows-native-dotnet]
- `AutoChangeStatusDialog.test.js`: [notifications]
- `build-scripts/build-all.ps1`: [build-packaging-ci]
- `build-scripts/dotnet/build-dotnet.cmd`: [build-packaging-ci]
- `build-scripts/download-dotnet-runtime.js`: [build-packaging-ci]
- `build-scripts/generate-third-party-licenses.js`: [build-packaging-ci]
- `build-scripts/patch-package-version.js`: [build-packaging-ci]
- `build-scripts/rename-builds.js`: [build-packaging-ci]
- `build-scripts/utils.js`: [build-packaging-ci]
- `client-desktop/shims/entity-cache-target.js`: [split-seams]
- `client-desktop/shims/user-cache-target.js`: [split-seams]
- `client-web/shims/app-api.js`: [notifications]
- `client-web/shims/current-instance-sync.js`: [current-instance]
- `client-web/shims/entity-cache-target.js`: [split-seams]
- `client-web/shims/user-cache-target.js`: [split-seams]
- `Dotnet/AppApi/Cef/**`: [build-packaging-ci]
- `Dotnet/AppApi/Cef/AppApiCef.cs`: [startup-and-host-os]
- `Dotnet/AppApi/Common/AppApiCommonBase.cs`: [startup-and-host-os]
- `Dotnet/AppApi/Electron/AppApiElectron.cs`: [startup-and-host-os]
- `Dotnet/AppApi/Electron/Folders.cs`: [windows-native-dotnet]
- `Dotnet/AppApi/Electron/GameHandler.cs`: [windows-native-dotnet]
- `Dotnet/AppApi/Electron/RegistryPlayerPrefs.cs`: [windows-native-dotnet]
- `Dotnet/AppApi/Electron/VrcDefaultPaths.cs`: [windows-native-dotnet]
- `Dotnet/AppApi/Electron/WindowsNative.cs`: [windows-native-dotnet]
- `Dotnet/AppApi/Electron/WindowsRegistry.cs`: [windows-native-dotnet]
- `Dotnet/Cef/**`: [build-packaging-ci]
- `Dotnet/LogWatcher.cs`: [notifications]
- `Dotnet/Overlay/Cef/**`: [build-packaging-ci]
- `Dotnet/Overlay/Electron/VRCXVRElectron.cs`: [windows-native-dotnet]
- `Dotnet/Overlay/Electron/WindowsOverlay.cs`: [windows-native-dotnet]
- `Dotnet/Program.cs`: [windows-native-dotnet]
- `Dotnet/Update.cs`: [updater]
- `Dotnet/VRCX-Cef.csproj`: [build-packaging-ci]
- `Dotnet/VRCX-Electron.csproj`: [windows-native-dotnet]
- `electron-builder.config.js`: [build-packaging-ci], [notifications]
- `eslint.config.mjs`: [build-packaging-ci]
- `Folders.cs`: [windows-native-dotnet]
- `GLContextWindows.cs`: [windows-native-dotnet]
- `InstanceActionBar.vue`: [current-instance]
- `InstanceCard.test.js`: [current-instance]
- `instanceCardDrift.test.js`: [current-instance]
- `NavMenuFolderItem.vue`: [notifications]
- `navMenuUtils.js`: [notifications]
- `overlayDispatch.test.js`: [notifications]
- `OverlayFrameSinkElectron.cs`: [windows-native-dotnet]
- `oxlint.config.mts`: [build-packaging-ci]
- `package.json`: [build-packaging-ci], [upstream-test-fixes], [updater]
- `pnpm-workspace.yaml`: [build-packaging-ci]
- `README.md`: [build-packaging-ci]
- `server/package.json`: [build-packaging-ci]
- `server/scripts/check-update-tests.js`: [updater]
- `server/test/lock.test.js`: [upstream-test-fixes]
- `server/test/overlay-shm.test.js`: [windows-native-dotnet]
- `server/test/windows-update-script.test.js`: [updater]
- `src-electron/main.js`: [split-seams], [updater], [windows-native-dotnet], [notifications], [other-features], [fork-hooks]
- `src-electron/overlayShm.js`: [windows-native-dotnet]
- `src-electron/preload.js`: [build-packaging-ci], [split-seams], [updater], [notifications]
- `src-electron/updateDownloadGuard.js`: [updater]
- `src-electron/windowsUpdateScript.js`: [updater]
- `src-electron/zoom.js`: [other-features]
- `src/**/__tests__/**`: [upstream-test-fixes]
- `src/api/avatar.ts`: [split-seams]
- `src/api/entityCache.ts`: [split-seams]
- `src/api/group.ts`: [split-seams]
- `src/api/queryRequest.ts`: [split-seams]
- `src/api/userCache.ts`: [split-seams]
- `src/api/world.ts`: [split-seams]
- `src/components/dialogs/AvatarDialog/AvatarDialog.vue`: [other-features]
- `src/components/dialogs/AvatarDialog/AvatarPerformanceTab.vue`: [other-features]
- `src/components/dialogs/InviteDialog/sendInviteColumns.jsx`: [upstream-test-fixes]
- `src/components/dialogs/UserDialog/__tests__/UserDialogInfoTab.test.js`: [current-instance]
- `src/components/dialogs/UserDialog/UserDialog.vue`: [friends-and-users]
- `src/components/dialogs/UserDialog/UserDialogAvatarsTab.vue`: [friends-and-users]
- `src/components/dialogs/UserDialog/UserDialogInfoTab.vue`: [current-instance], [other-features]
- `src/components/dialogs/UserDialog/useUserDialogCommands.js`: [friends-and-users]
- `src/components/InstanceActionBar.vue`: [upstream-test-fixes]
- `src/components/InstanceCard.vue`: [current-instance]
- `src/components/InstanceInfo.vue`: [current-instance]
- `src/components/InstanceUserList.vue`: [current-instance]
- `src/components/nav-menu/NavMenu.vue`: [branding-and-versioning], [notifications]
- `src/components/nav-menu/NavMenuFooter.vue`: [branding-and-versioning]
- `src/components/StatusBar.vue`: [split-seams]
- `src/components/statusBarUtils.js`: [split-seams]
- `src/coordinators/__tests__/dialogStaleRef.test.js`: [friends-and-users]
- `src/coordinators/__tests__/groupCoordinator.test.js`: [split-seams]
- `src/coordinators/avatarCoordinator.js`: [friends-and-users], [split-seams]
- `src/coordinators/cacheCoordinator.js`: [split-seams]
- `src/coordinators/favoriteCoordinator.js`: [split-seams]
- `src/coordinators/friendPresenceCoordinator.js`: [friends-and-users]
- `src/coordinators/friendRelationshipCoordinator.js`: [notifications], [friends-and-users]
- `src/coordinators/friendSyncCoordinator.js`: [friends-and-users]
- `src/coordinators/gameCoordinator.js`: [other-features]
- `src/coordinators/gameLogCoordinator.js`: [notifications]
- `src/coordinators/groupCoordinator.js`: [split-seams], [friends-and-users]
- `src/coordinators/userCoordinator.js`: [friends-and-users]
- `src/coordinators/worldCoordinator.js`: [split-seams], [friends-and-users]
- `src/plugins/i18n.js`: [fork-hooks]
- `src/plugins/interopApi.js`: [split-seams] , [fork-hooks]
- `src/plugins/router.js`: [current-instance]
- `src/services/database/feed.js`: [friends-and-users]
- `src/services/database/notifications.js`: [notifications]
- `src/services/request.js`: [split-seams]
- `src/services/websocket.js`: [split-seams], [notifications]
- `src/shared/constants/link.js`: [branding-and-versioning]
- `src/shared/constants/tools.js`: [current-instance]
- `src/shared/utils/__tests__/activityEngine.test.js`: [activity]
- `src/shared/utils/__tests__/avatarPerformance.test.js`: [other-features]
- `src/shared/utils/__tests__/unhandledRejection.test.js`: [split-seams]
- `src/shared/utils/activityEngine.js`: [activity]
- `src/shared/utils/avatarPerformance.js`: [other-features]
- `src/shared/utils/base/devtool.js`: [friends-and-users]
- `src/shared/utils/hostOs.js`: [startup-and-host-os]
- `src/shared/utils/unhandledRejection.js`: [split-seams]
- `src/shared/utils/vrcBackup.js`: [other-features]
- `src/shared/utils/zoom.js`: [other-features]
- `src/shared/utils/__tests__/zoom.test.js`: [other-features]
- `src/stores/activity.js`: [activity], [split-seams]
- `src/stores/currentInstance.js`: [current-instance]
- `src/stores/friend.js`: [friends-and-users]
- `src/stores/instance.js`: [notifications]
- `src/stores/launch.js`: [startup-and-host-os]
- `src/stores/notification/index.js`: [notifications], [friends-and-users] , [fork-hooks]
- `src/stores/notification/overlayDispatch.js`: [notifications]
- `src/stores/settings/advanced.js`: [other-features]
- `src/stores/settings/appearance.js`: [friends-and-users]
- `src/stores/settings/__tests__/notificationsTtsVoices.test.js`: [startup-and-host-os]
- `src/stores/settings/general.js`: [startup-and-host-os]
- `src/stores/settings/notifications.js`: [startup-and-host-os], [notifications]
- `src/stores/ui.js`: [notifications]
- `src/stores/vrcx.js`: [other-features]
- `src/stores/vrcxUpdater.js`: [split-seams], [updater], [startup-and-host-os] , [fork-hooks]
- `src/styles/globals.css`: [split-seams]
- `src/types/globals.d.ts`: [updater], [startup-and-host-os], [notifications]
- `src/views/CurrentInstance/CurrentInstance.vue`: [current-instance]
- `src/views/Favorites/FavoritesAvatar.vue`: [split-seams]
- `src/views/Favorites/FavoritesWorld.vue`: [split-seams]
- `src/views/FriendLog/FriendLog.vue`: [friends-and-users]
- `src/views/FriendsLocations/__tests__/FriendsLocations.test.js`: [upstream-test-fixes]
- `src/views/GameLog/components/GameLogSessionsSegment.vue`: [upstream-test-fixes]
- `src/views/PlayerList/__tests__/columns.test.js`: [upstream-test-fixes]
- `src/views/Settings/components/Tabs/AdvancedTab.vue`: [startup-and-host-os]
- `src/views/Settings/components/Tabs/InterfaceTab.vue`: [notifications], [other-features]
- `src/views/Settings/components/Tabs/NotificationsTab.vue`: [notifications]
- `src/views/Settings/components/Tabs/SystemTab.vue`: [build-packaging-ci], [updater], [startup-and-host-os]
- `src/views/Settings/components/Tabs/VrTab.vue`: [startup-and-host-os]
- `src/views/Settings/dialogs/LaunchOptionsDialog.vue`: [startup-and-host-os]
- `src/views/Settings/dialogs/ChangelogDialog.vue`: [updater]
- `src/views/Settings/dialogs/__tests__/ChangelogDialog.test.js`: [updater]
- `src/views/Settings/dialogs/TranslationApiDialog.vue`: [other-features]
- `src/views/Sidebar/**/__tests__/**`: [friends-and-users]
- `src/views/Sidebar/components/FriendItem.vue`: [friends-and-users]
- `src/views/Sidebar/components/NotificationCenterSheet.vue`: [notifications]
- `src/views/Sidebar/Sidebar.vue`: [notifications], [friends-and-users]
- `src/views/Tools/Gallery.vue`: [other-features]
- `src/views/Tools/dialogs/AutoChangeStatusDialog.vue`: [notifications]
- `src/views/Tools/dialogs/RegistryBackupDialog.vue`: [other-features]
- `src/vite.config.js`: [split-seams], [startup-and-host-os]
- `SystemMonitorElectron.cs`: [windows-native-dotnet]
- `tests/dotnet/**`: [windows-native-dotnet]
- `tests/dotnet/VRCX.Tests/VrcDefaultPathsTests.cs`: [windows-native-dotnet]
- `vitest.config.js`: [build-packaging-ci]
- `VRCX.slnx`: [build-packaging-ci]
- `WindowsShell.cs`: [windows-native-dotnet]

## Notes

`src/App.vue` needed **no edit** — the server-login gate lives entirely in `client-web/**`; `src/app.js` top-level-awaits and mounts with no hook to gate on inside `App.vue` itself. `Dotnet/**` is modified only where this table says so (`Dotnet/Program.cs`, `Dotnet/AppApi/Electron/GameHandler.cs`, `Dotnet/AppApi/Electron/RegistryPlayerPrefs.cs`, `Dotnet/AppApi/Electron/Folders.cs`, `Dotnet/AppApi/Electron/WindowsNative.cs`, `Dotnet/AppApi/Electron/VrcDefaultPaths.cs`, `Dotnet/Overlay/Electron/VRCXVRElectron.cs`, `Dotnet/Overlay/Electron/SystemMonitorElectron.cs`, `Dotnet/VRCX-Electron.csproj`, `Dotnet/AppApi/Common/AppApiCommonBase.cs`, `Dotnet/AppApi/Cef/AppApiCef.cs`, `Dotnet/AppApi/Electron/AppApiElectron.cs`, `Dotnet/Update.cs`) — everything else under `Dotnet/**` remains untouched. Nothing else under `src/`, `Dotnet/`, or `src-electron/` has been modified.

[activity]: patch-inventory/activity.md
[branding-and-versioning]: patch-inventory/branding-and-versioning.md
[build-packaging-ci]: patch-inventory/build-packaging-ci.md
[current-instance]: patch-inventory/current-instance.md
[fork-hooks]: patch-inventory/fork-hooks.md
[friends-and-users]: patch-inventory/friends-and-users.md
[notifications]: patch-inventory/notifications.md
[other-features]: patch-inventory/other-features.md
[split-seams]: patch-inventory/split-seams.md
[startup-and-host-os]: patch-inventory/startup-and-host-os.md
[updater]: patch-inventory/updater.md
[upstream-test-fixes]: patch-inventory/upstream-test-fixes.md
[windows-native-dotnet]: patch-inventory/windows-native-dotnet.md
