/**
 * The facade check: each upstream function the fork calls, with the type
 * TypeScript infers from upstream's JSDoc, assigned to its facade in
 * `server/src/upstream/`. A removed or renamed export, a changed arity, or a
 * changed annotated parameter or result fails `pnpm run typecheck:upstream`.
 *
 * Only `tsconfig.upstream-contract.json` can type this file: it reads
 * upstream's JavaScript and maps `@/` to `vrcx-patched/src/`. In the root project
 * every upstream export is `any` and the check would pass whatever changed.
 * Never run, only type-checked.
 */
import { storeToRefs } from 'pinia';

import { addGameLogEntry } from '@/coordinators/gameLogCoordinator.js';
import { runUpdateIsGameRunningFlow } from '@/coordinators/gameCoordinator.js';
import { runLastLocationResetFlow, runUpdateCurrentUserLocationFlow } from '@/coordinators/locationCoordinator.js';
import { applyCurrentUser, applyPublicProfile, applyUser } from '@/coordinators/userCoordinator.js';
import { logPendingFriendRequestImport } from '@/coordinators/friendRelationshipCoordinator.js';
import { applyGroup, handleGroupList } from '@/coordinators/groupCoordinator.js';
import {
    getLocalAvatarFavorites,
    getLocalFriendFavorites,
    getLocalWorldFavorites,
    refreshFavorites
} from '@/coordinators/favoriteCoordinator.js';
import gameLogService from '@/services/gameLog.js';
import { setTempAutoAcceptEnabled, setTempAutoAcceptUserIds } from '@/shared/utils/tempAutoAccept.js';
import { findUserByDisplayName } from '@/shared/utils/user.js';
import { useGameStore } from '@/stores/game.js';
import { useGameLogStore } from '@/stores/gameLog/index.js';
import { useInstanceStore } from '@/stores/instance.js';
import { useUserStore } from '@/stores/user.js';
import { useVrStore } from '@/stores/vr.js';
import { useFriendStore } from '@/stores/friend.js';
import { useNotificationStore } from '@/stores/notification/index.js';
import { useDiscordPresenceSettingsStore } from '@/stores/settings/discordPresence.js';
import { useGeneralSettingsStore } from '@/stores/settings/general.js';
import { useUpdateLoopStore } from '@/stores/updateLoop.js';

import type * as Favorites from '../../src/upstream/favorites.d.ts';
import type * as Game from '../../src/upstream/game.d.ts';
import type * as GameLog from '../../src/upstream/game-log.d.ts';
import type * as Group from '../../src/upstream/group.d.ts';
import type * as Notification from '../../src/upstream/notification.d.ts';
import type * as Settings from '../../src/upstream/settings.d.ts';
import type * as TempAutoAccept from '../../src/upstream/temp-auto-accept.d.ts';
import type * as User from '../../src/upstream/user.d.ts';

/** Where upstream does not annotate an export, only its existence can be checked. */
type ExistenceOnly = (...args: any[]) => unknown;

declare const notificationStore: ReturnType<typeof useNotificationStore>;
declare const generalSettingsStore: ReturnType<typeof useGeneralSettingsStore>;
declare const friendStore: ReturnType<typeof useFriendStore>;
declare const discordPresenceSettingsStore: ReturnType<typeof useDiscordPresenceSettingsStore>;
declare const updateLoopStore: ReturnType<typeof useUpdateLoopStore>;
declare const gameStore: ReturnType<typeof useGameStore>;
declare const gameLogStore: ReturnType<typeof useGameLogStore>;
declare const instanceStore: ReturnType<typeof useInstanceStore>;
declare const vrStore: ReturnType<typeof useVrStore>;
declare const userStore: ReturnType<typeof useUserStore>;
const notificationRefs = storeToRefs(notificationStore);

export const checks = {
    // game-log.d.ts
    addGameLogEntry: addGameLogEntry satisfies GameLog.AddGameLogEntry,
    parseRawGameLog: gameLogService.parseRawGameLog satisfies ExistenceOnly,
    saveNowPlayingMemory: gameLogStore.saveNowPlayingMemory satisfies GameLog.SaveNowPlayingMemory,
    // game.d.ts
    runUpdateIsGameRunningFlow: runUpdateIsGameRunningFlow satisfies Game.RunUpdateIsGameRunningFlow,
    setIsGameRunning: gameStore.setIsGameRunning satisfies Game.SetIsGameRunning,
    setLastSession: gameStore.setLastSession satisfies Game.SetLastSession,
    // location.d.ts
    runLastLocationResetFlow: runLastLocationResetFlow satisfies ExistenceOnly,
    runUpdateCurrentUserLocationFlow: runUpdateCurrentUserLocationFlow satisfies ExistenceOnly,
    updateCurrentInstanceWorld: instanceStore.updateCurrentInstanceWorld satisfies ExistenceOnly,
    getCurrentInstanceUserList: instanceStore.getCurrentInstanceUserList satisfies ExistenceOnly,
    applyWorldDialogInstances: instanceStore.applyWorldDialogInstances satisfies ExistenceOnly,
    applyGroupDialogInstances: instanceStore.applyGroupDialogInstances satisfies ExistenceOnly,
    updateVRLastLocation: vrStore.updateVRLastLocation satisfies ExistenceOnly,
    applyUserDialogLocation: userStore.applyUserDialogLocation satisfies ExistenceOnly,
    // user.d.ts
    applyUser: applyUser satisfies User.ApplyUser,
    applyCurrentUser: applyCurrentUser satisfies User.ApplyCurrentUser,
    applyPublicProfile: applyPublicProfile satisfies User.ApplyPublicProfile,
    logPendingFriendRequestImport: logPendingFriendRequestImport satisfies User.LogPendingFriendRequestImport,
    findUserByDisplayName: findUserByDisplayName satisfies ExistenceOnly,
    // group.d.ts
    applyGroup: applyGroup satisfies Group.ApplyGroup,
    handleGroupList: handleGroupList satisfies ExistenceOnly,
    // favorites.d.ts
    getLocalFriendFavorites: getLocalFriendFavorites satisfies Favorites.GetLocalFriendFavorites,
    getLocalWorldFavorites: getLocalWorldFavorites satisfies Favorites.GetLocalWorldFavorites,
    getLocalAvatarFavorites: getLocalAvatarFavorites satisfies Favorites.GetLocalAvatarFavorites,
    refreshFavorites: refreshFavorites satisfies Favorites.RefreshFavorites,
    // notification.d.ts
    handleNotification: notificationStore.handleNotification satisfies ExistenceOnly,
    handleNotificationV2: notificationStore.handleNotificationV2 satisfies ExistenceOnly,
    handlePipelineNotification: notificationStore.handlePipelineNotification satisfies ExistenceOnly,
    handleGameLogNotification:
        notificationStore.handleGameLogNotification satisfies Notification.HandleGameLogNotification,
    inventoryBundleDialog: notificationRefs.inventoryBundleDialog satisfies Notification.InventoryBundleDialog,
    freeStoreItemDialog: notificationRefs.freeStoreItemDialog satisfies Notification.FreeStoreItemDialog,
    // settings.d.ts
    setLocalFavoriteFriendsGroups:
        generalSettingsStore.setLocalFavoriteFriendsGroups satisfies Settings.SetLocalFavoriteFriendsGroups,
    updateLocalFavoriteFriends: friendStore.updateLocalFavoriteFriends satisfies ExistenceOnly,
    saveDiscordOption: discordPresenceSettingsStore.saveDiscordOption satisfies ExistenceOnly,
    setNextClearVRCXCacheCheck: updateLoopStore.setNextClearVRCXCacheCheck satisfies ExistenceOnly,
    // temp-auto-accept.d.ts
    setTempAutoAcceptEnabled: setTempAutoAcceptEnabled satisfies TempAutoAccept.SetTempAutoAcceptEnabled,
    setTempAutoAcceptUserIds: setTempAutoAcceptUserIds satisfies TempAutoAccept.SetTempAutoAcceptUserIds
};

// The sentinels: each assigns a wrong facade under `@ts-expect-error`. If
// inference ever falls back to `any`, for a module or through Pinia for a
// store (one per store, since one bad line in a store's setup turns all its
// members into `any`), the wrong facade compiles, the directive goes unused
// and the check fails.
// @ts-expect-error sentinel: fails if upstream types fall back to any
addGameLogEntry satisfies (gameLog: number) => string;
// @ts-expect-error sentinel: fails if parameters are compared both ways, which accepts a narrowed upstream parameter
addGameLogEntry satisfies (gameLog: object, location: string | number) => Promise<void>;
// @ts-expect-error sentinel: fails if the notification store's types fall back to any
notificationStore.handleGameLogNotification satisfies (gameLog: number) => string;
// @ts-expect-error sentinel: fails if the general settings store's types fall back to any
generalSettingsStore.setLocalFavoriteFriendsGroups satisfies (value: number) => string;
// @ts-expect-error sentinel: fails if the friend store's types fall back to any
friendStore.updateLocalFavoriteFriends satisfies (value: number) => string;
// @ts-expect-error sentinel: fails if the Discord presence settings store's types fall back to any
discordPresenceSettingsStore.saveDiscordOption satisfies (value: number) => string;
// @ts-expect-error sentinel: fails if the update loop store's types fall back to any
updateLoopStore.setNextClearVRCXCacheCheck satisfies (value: number) => string;
// @ts-expect-error sentinel: fails if the game store's types fall back to any
gameStore.setLastSession satisfies (value: string) => string;
