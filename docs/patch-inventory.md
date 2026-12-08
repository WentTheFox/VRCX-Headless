## 5. Patch inventory

> Every edit to an upstream-owned file (`src/**`, `Dotnet/**`, `src-electron/**`, build config), per invariant 6 in `CLAUDE.md`. Section numbers (§5, §9, §10) are kept from the original single-file guide so cross-references stay valid. This file is the index; the entries live in [`docs/patch-inventory/`](patch-inventory/), one file per topic.

Prefer aliasing when a clean seam exists (invariants 2-3), but patch as much as is actually necessary; there is no size cap.

## Resolving a sync conflict

1. Find the conflicted file in the **path index** below (search for the path) and open only the topic file(s) it points to.
2. In that file, search for the path to find every row that mentions it (a file can appear in several rows, and in several topic files).
3. Re-apply each row's change using its **Anchor** column, and update the row if the code moved.

A conflicting file with no row here should have no fork edit: take upstream's version (for `src/services/database/**` and `src/services/config.js`, a conflict means invariant 1 was broken).

## Adding an entry

1. Pick the topic file whose **Add a row here when** line fits (table below). Match on *why* the edit exists, not on which file it touches.
2. Append a row at the bottom of that file's table: `File | Change | Why not an alias | Anchor`, with a `(YYYY-MM-DD)` date in the Change cell. One row per logical change; a row may list several files.
3. Add every upstream-owned file the row touches to the **path index** below, so a conflict in that file finds the row. Keep it sorted.
4. If no topic fits, create `docs/patch-inventory/<slug>.md` by copying an existing file's header (title, Covers, Add a row here when, table) and add it to the topic table. Don't let `other-features.md` grow.
5. Fork-owned new files (`server/**`, `client-web/**`, `client-desktop/**`) need no row; mention one only as part of an edit to an upstream file.
6. Don't pad table columns with spaces (the old single file reached 800 KB that way).

## Topics

| File | Topic | Rows |
| --- | --- | --- |
| [`build-packaging-ci.md`](patch-inventory/build-packaging-ci.md) | Build, packaging, CI and dependencies | 20 |
| [`upstream-test-fixes.md`](patch-inventory/upstream-test-fixes.md) | Upstream test and format fixes | 6 |
| [`split-seams.md`](patch-inventory/split-seams.md) | Client/server split seams | 16 |
| [`branding-and-versioning.md`](patch-inventory/branding-and-versioning.md) | Fork branding and version display | 4 |
| [`updater.md`](patch-inventory/updater.md) | Fork updater and self-update | 8 |
| [`windows-native-dotnet.md`](patch-inventory/windows-native-dotnet.md) | Windows native support in the Electron client (`Dotnet/**`) | 8 |
| [`startup-and-host-os.md`](patch-inventory/startup-and-host-os.md) | Startup, SteamVR launch and host-OS gating | 12 |
| [`notifications.md`](patch-inventory/notifications.md) | Notifications, tray dots and auto-accept | 7 |
| [`friends-and-users.md`](patch-inventory/friends-and-users.md) | Friends, friend log, sidebar and user/avatar lookups | 8 |
| [`current-instance.md`](patch-inventory/current-instance.md) | Current Instance page and shared instance card | 4 |
| [`other-features.md`](patch-inventory/other-features.md) | Other fork features and fixes | 6 |
| [`activity.md`](patch-inventory/activity.md) | Activity tab sessions, caches and counting | 2 |

## Path index

| Path (as written in the rows) | Topic file(s) |
| --- | --- |
| `__tests__/vrcBackup.test.js` | [other-features](patch-inventory/other-features.md) |
| `.github/actions/build-electron/action.yaml` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `.github/workflows/ci.yaml` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `.github/workflows/github_actions.yml` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `.gitignore` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `AppApiElectron.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `AutoChangeStatusDialog.test.js` | [notifications](patch-inventory/notifications.md) |
| `build-scripts/build-all.ps1` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/dotnet/build-dotnet.cmd` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/download-dotnet-runtime.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/generate-third-party-licenses.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/patch-package-version.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/rename-builds.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `build-scripts/utils.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `client-desktop/shims/entity-cache-target.js` | [split-seams](patch-inventory/split-seams.md) |
| `client-desktop/shims/user-cache-target.js` | [split-seams](patch-inventory/split-seams.md) |
| `client-web/shims/app-api.js` | [notifications](patch-inventory/notifications.md) |
| `client-web/shims/current-instance-sync.js` | [current-instance](patch-inventory/current-instance.md) |
| `client-web/shims/entity-cache-target.js` | [split-seams](patch-inventory/split-seams.md) |
| `client-web/shims/user-cache-target.js` | [split-seams](patch-inventory/split-seams.md) |
| `Dotnet/AppApi/Cef/**` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `Dotnet/AppApi/Cef/AppApiCef.cs` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `Dotnet/AppApi/Common/AppApiCommonBase.cs` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `Dotnet/AppApi/Electron/AppApiElectron.cs` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `Dotnet/AppApi/Electron/Folders.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/AppApi/Electron/GameHandler.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/AppApi/Electron/RegistryPlayerPrefs.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/AppApi/Electron/VrcDefaultPaths.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/AppApi/Electron/WindowsNative.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/AppApi/Electron/WindowsRegistry.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/Cef/**` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `Dotnet/DBMerger/Merger.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/LogWatcher.cs` | [notifications](patch-inventory/notifications.md) |
| `Dotnet/Overlay/Cef/**` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `Dotnet/Overlay/Electron/VRCXVRElectron.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/Overlay/Electron/WindowsOverlay.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/Program.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `Dotnet/Update.cs` | [updater](patch-inventory/updater.md) |
| `Dotnet/VRCX-Cef.csproj` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `Dotnet/VRCX-Electron.csproj` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `electron-builder.config.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [notifications](patch-inventory/notifications.md) |
| `eslint.config.mjs` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `Folders.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `GLContextWindows.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `InstanceActionBar.vue` | [current-instance](patch-inventory/current-instance.md) |
| `InstanceCard.test.js` | [current-instance](patch-inventory/current-instance.md) |
| `instanceCardDrift.test.js` | [current-instance](patch-inventory/current-instance.md) |
| `NavMenuFolderItem.vue` | [notifications](patch-inventory/notifications.md) |
| `navMenuUtils.js` | [notifications](patch-inventory/notifications.md) |
| `notification.test.js` | [notifications](patch-inventory/notifications.md) |
| `overlayDispatch.test.js` | [notifications](patch-inventory/notifications.md) |
| `OverlayFrameSinkElectron.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `oxlint.config.mts` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `package.json` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [upstream-test-fixes](patch-inventory/upstream-test-fixes.md), [updater](patch-inventory/updater.md) |
| `pnpm-workspace.yaml` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `README.md` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `server/package.json` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `server/scripts/check-update-tests.js` | [updater](patch-inventory/updater.md) |
| `server/test/lock.test.js` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `server/test/overlay-shm.test.js` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `server/test/windows-update-script.test.js` | [updater](patch-inventory/updater.md) |
| `src-electron/main.js` | [split-seams](patch-inventory/split-seams.md), [updater](patch-inventory/updater.md), [windows-native-dotnet](patch-inventory/windows-native-dotnet.md), [notifications](patch-inventory/notifications.md), [other-features](patch-inventory/other-features.md) |
| `src-electron/overlayShm.js` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `src-electron/preload.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [split-seams](patch-inventory/split-seams.md), [updater](patch-inventory/updater.md), [notifications](patch-inventory/notifications.md) |
| `src-electron/updateDownloadGuard.js` | [updater](patch-inventory/updater.md) |
| `src-electron/windowsUpdateScript.js` | [updater](patch-inventory/updater.md) |
| `src-electron/zoom.js` | [other-features](patch-inventory/other-features.md) |
| `src/**/__tests__/**` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `src/api/avatar.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/api/entityCache.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/api/group.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/api/queryRequest.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/api/userCache.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/api/world.ts` | [split-seams](patch-inventory/split-seams.md) |
| `src/components/dialogs/AvatarDialog/AvatarDialog.vue` | [other-features](patch-inventory/other-features.md) |
| `src/components/dialogs/AvatarDialog/AvatarPerformanceTab.vue` | [other-features](patch-inventory/other-features.md) |
| `src/components/dialogs/UserDialog/__tests__/UserDialogInfoTab.test.js` | [current-instance](patch-inventory/current-instance.md) |
| `src/components/dialogs/UserDialog/UserDialog.vue` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/components/dialogs/UserDialog/UserDialogAvatarsTab.vue` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/components/dialogs/UserDialog/UserDialogInfoTab.vue` | [current-instance](patch-inventory/current-instance.md), [other-features](patch-inventory/other-features.md) |
| `src/components/dialogs/UserDialog/useUserDialogCommands.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/components/InstanceActionBar.vue` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `src/components/InstanceCard.vue` | [current-instance](patch-inventory/current-instance.md) |
| `src/components/InstanceInfo.vue` | [current-instance](patch-inventory/current-instance.md) |
| `src/components/InstanceUserList.vue` | [current-instance](patch-inventory/current-instance.md) |
| `src/components/nav-menu/NavMenu.vue` | [branding-and-versioning](patch-inventory/branding-and-versioning.md), [notifications](patch-inventory/notifications.md) |
| `src/components/nav-menu/NavMenuFooter.vue` | [branding-and-versioning](patch-inventory/branding-and-versioning.md) |
| `src/components/StatusBar.vue` | [split-seams](patch-inventory/split-seams.md) |
| `src/components/statusBarUtils.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/coordinators/__tests__/dialogStaleRef.test.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/__tests__/groupCoordinator.test.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/coordinators/avatarCoordinator.js` | [friends-and-users](patch-inventory/friends-and-users.md), [split-seams](patch-inventory/split-seams.md) |
| `src/coordinators/cacheCoordinator.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/coordinators/favoriteCoordinator.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/coordinators/friendPresenceCoordinator.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/friendRelationshipCoordinator.js` | [notifications](patch-inventory/notifications.md), [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/friendSyncCoordinator.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/gameCoordinator.js` | [other-features](patch-inventory/other-features.md) |
| `src/coordinators/gameLogCoordinator.js` | [notifications](patch-inventory/notifications.md) |
| `src/coordinators/groupCoordinator.js` | [split-seams](patch-inventory/split-seams.md), [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/userCoordinator.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/coordinators/worldCoordinator.js` | [split-seams](patch-inventory/split-seams.md), [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/localization/en.json` | [split-seams](patch-inventory/split-seams.md), [branding-and-versioning](patch-inventory/branding-and-versioning.md), [updater](patch-inventory/updater.md), [startup-and-host-os](patch-inventory/startup-and-host-os.md), [notifications](patch-inventory/notifications.md), [friends-and-users](patch-inventory/friends-and-users.md), [current-instance](patch-inventory/current-instance.md), [other-features](patch-inventory/other-features.md) |
| `src/plugins/interopApi.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/plugins/router.js` | [current-instance](patch-inventory/current-instance.md) |
| `src/services/database/feed.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/services/database/notifications.js` | [notifications](patch-inventory/notifications.md) |
| `src/services/request.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/services/websocket.js` | [split-seams](patch-inventory/split-seams.md), [notifications](patch-inventory/notifications.md) |
| `src/shared/constants/link.js` | [branding-and-versioning](patch-inventory/branding-and-versioning.md) |
| `src/shared/constants/tools.js` | [current-instance](patch-inventory/current-instance.md) |
| `src/shared/utils/__tests__/activityEngine.test.js` | [activity](patch-inventory/activity.md) |
| `src/shared/utils/__tests__/avatarPerformance.test.js` | [other-features](patch-inventory/other-features.md) |
| `src/shared/utils/__tests__/unhandledRejection.test.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/shared/utils/activityEngine.js` | [activity](patch-inventory/activity.md) |
| `src/shared/utils/avatarPerformance.js` | [other-features](patch-inventory/other-features.md) |
| `src/shared/utils/base/devtool.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/shared/utils/hostOs.js` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/shared/utils/unhandledRejection.js` | [split-seams](patch-inventory/split-seams.md) |
| `src/shared/utils/vrcBackup.js` | [other-features](patch-inventory/other-features.md) |
| `src/shared/utils/zoom.js` | [other-features](patch-inventory/other-features.md) |
| `src/shared/utils/__tests__/zoom.test.js` | [other-features](patch-inventory/other-features.md) |
| `src/stores/__tests__/activity.test.js` | [activity](patch-inventory/activity.md) |
| `src/stores/__tests__/vrcxUpdater.test.js` | [updater](patch-inventory/updater.md) |
| `src/stores/activity.js` | [activity](patch-inventory/activity.md), [split-seams](patch-inventory/split-seams.md) |
| `src/stores/currentInstance.js` | [current-instance](patch-inventory/current-instance.md) |
| `src/stores/friend.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/stores/instance.js` | [notifications](patch-inventory/notifications.md) |
| `src/stores/launch.js` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/stores/notification/index.js` | [notifications](patch-inventory/notifications.md), [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/stores/notification/overlayDispatch.js` | [notifications](patch-inventory/notifications.md) |
| `src/stores/settings/advanced.js` | [other-features](patch-inventory/other-features.md) |
| `src/stores/settings/appearance.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/stores/settings/__tests__/notificationsTtsVoices.test.js` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/stores/settings/general.js` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/stores/settings/notifications.js` | [startup-and-host-os](patch-inventory/startup-and-host-os.md), [notifications](patch-inventory/notifications.md) |
| `src/stores/ui.js` | [notifications](patch-inventory/notifications.md) |
| `src/stores/vrcx.js` | [other-features](patch-inventory/other-features.md) |
| `src/stores/vrcxUpdater.js` | [split-seams](patch-inventory/split-seams.md), [updater](patch-inventory/updater.md), [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/styles/globals.css` | [split-seams](patch-inventory/split-seams.md) |
| `src/types/globals.d.ts` | [updater](patch-inventory/updater.md), [startup-and-host-os](patch-inventory/startup-and-host-os.md), [notifications](patch-inventory/notifications.md) |
| `src/views/CurrentInstance/CurrentInstance.vue` | [current-instance](patch-inventory/current-instance.md) |
| `src/views/Favorites/FavoritesAvatar.vue` | [split-seams](patch-inventory/split-seams.md) |
| `src/views/Favorites/FavoritesWorld.vue` | [split-seams](patch-inventory/split-seams.md) |
| `src/views/FriendLog/FriendLog.vue` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/views/FriendsLocations/__tests__/FriendsLocations.test.js` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `src/views/GameLog/components/GameLogSessionsSegment.vue` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `src/views/PlayerList/__tests__/columns.test.js` | [upstream-test-fixes](patch-inventory/upstream-test-fixes.md) |
| `src/views/Settings/components/Tabs/AdvancedTab.vue` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/views/Settings/components/Tabs/InterfaceTab.vue` | [notifications](patch-inventory/notifications.md), [other-features](patch-inventory/other-features.md) |
| `src/views/Settings/components/Tabs/NotificationsTab.vue` | [notifications](patch-inventory/notifications.md) |
| `src/views/Settings/components/Tabs/SystemTab.vue` | [build-packaging-ci](patch-inventory/build-packaging-ci.md), [updater](patch-inventory/updater.md), [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/views/Settings/components/Tabs/VrTab.vue` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/views/Settings/dialogs/LaunchOptionsDialog.vue` | [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `src/views/Settings/dialogs/ChangelogDialog.vue` | [updater](patch-inventory/updater.md) |
| `src/views/Settings/dialogs/__tests__/ChangelogDialog.test.js` | [updater](patch-inventory/updater.md) |
| `src/views/Settings/dialogs/TranslationApiDialog.vue` | [other-features](patch-inventory/other-features.md) |
| `src/views/Sidebar/**/__tests__/**` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/views/Sidebar/components/__tests__/FriendItem.test.js` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/views/Sidebar/components/FriendItem.vue` | [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/views/Sidebar/components/NotificationCenterSheet.vue` | [notifications](patch-inventory/notifications.md) |
| `src/views/Sidebar/Sidebar.vue` | [notifications](patch-inventory/notifications.md), [friends-and-users](patch-inventory/friends-and-users.md) |
| `src/views/Tools/Gallery.vue` | [other-features](patch-inventory/other-features.md) |
| `src/views/Tools/dialogs/AutoChangeStatusDialog.vue` | [notifications](patch-inventory/notifications.md) |
| `src/views/Tools/dialogs/RegistryBackupDialog.vue` | [other-features](patch-inventory/other-features.md) |
| `src/vite.config.js` | [split-seams](patch-inventory/split-seams.md), [startup-and-host-os](patch-inventory/startup-and-host-os.md) |
| `SystemMonitorElectron.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `tests/dotnet/**` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `tests/dotnet/VRCX.Tests/VrcDefaultPathsTests.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |
| `vitest.config.js` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `VRCX.slnx` | [build-packaging-ci](patch-inventory/build-packaging-ci.md) |
| `WindowsShell.cs` | [windows-native-dotnet](patch-inventory/windows-native-dotnet.md) |

## Notes

`src/App.vue` needed **no edit** — the server-login gate lives entirely in `client-web/**`; `src/app.js` top-level-awaits and mounts with no hook to gate on inside `App.vue` itself. `Dotnet/**` is modified only where this table says so (`Dotnet/Program.cs`, `Dotnet/AppApi/Electron/GameHandler.cs`, `Dotnet/AppApi/Electron/RegistryPlayerPrefs.cs`, `Dotnet/AppApi/Electron/Folders.cs`, `Dotnet/AppApi/Electron/WindowsNative.cs`, `Dotnet/AppApi/Electron/VrcDefaultPaths.cs`, `Dotnet/Overlay/Electron/VRCXVRElectron.cs`, `Dotnet/Overlay/Electron/SystemMonitorElectron.cs`, `Dotnet/VRCX-Electron.csproj`, `Dotnet/AppApi/Common/AppApiCommonBase.cs`, `Dotnet/AppApi/Cef/AppApiCef.cs`, `Dotnet/AppApi/Electron/AppApiElectron.cs`, `Dotnet/Update.cs`) — everything else under `Dotnet/**` remains untouched. Nothing else under `src/`, `Dotnet/`, or `src-electron/` has been modified.
