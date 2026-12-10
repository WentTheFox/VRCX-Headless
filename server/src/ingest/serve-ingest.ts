/**
 * Device ingest as `serve` runs it: the device channel with the ingest sink,
 * the lookup budget, the pipeline frame hold, the rules that close a session
 * its device cannot close itself, a session left open across a restart
 * (`boot-restore.ts`), the Current Instance snapshot, which the server alone
 * publishes from the lines it runs, and the activity clock's bound.
 */
import { watch } from 'vue';

import type { SQLiteContract } from '../db/database.ts';
import { createDeviceChannel, type DeviceChannel } from '../device/channel.ts';
import { CloseRules, presenceOf } from '../device/close-rules.ts';
import { holdIncomingFrames, releaseIncomingFrames } from '../globals.ts';
import { useDeviceHorizon } from '../shims/clock.ts';
import { apiRowToleranceMs } from './api-row-cleanup.ts';
import { createBootRestore } from './boot-restore.ts';
import { createDeviceIngest, type DeviceIngest, type UpstreamIngest } from './device-ingest.ts';
import { eventNow } from './event-clock.ts';
import { guardIngestLookups, installLookupBudget, LookupBudget } from './lookup-budget.ts';
import { prefetchYouTube } from './youtube-prefetch.ts';

/**
 * Upstream's game-log entry points and its location and game stores, loaded
 * when the first line arrives, or at start-up for a session left open.
 *
 * @param userRequest Upstream's `userRequest`, for the players a rebuilt instance holds
 */
async function loadUpstreamIngest(userRequest: Record<string, any>): Promise<UpstreamIngest> {
    const [
        { addGameLogEntry },
        { runLastLocationResetFlow, runUpdateCurrentUserLocationFlow },
        { runUpdateIsGameRunningFlow },
        { default: gameLogService },
        { default: configRepository },
        { findUserByDisplayName },
        { useLocationStore },
        { useAdvancedSettingsStore },
        { useGameStore },
        { useUserStore },
        { useFriendStore },
        { useInstanceStore },
        { useVrStore },
        { useNotificationStore },
        { useGameLogStore },
        { dbVars },
        { watchState }
    ] = await Promise.all([
        import('../../../vrcx/src/coordinators/gameLogCoordinator.js'),
        import('../../../vrcx/src/coordinators/locationCoordinator.js'),
        import('../../../vrcx/src/coordinators/gameCoordinator.js'),
        import('../../../vrcx/src/services/gameLog.js'),
        import('../../../vrcx/src/services/config.js'),
        import('../../../vrcx/src/shared/utils/user.js'),
        import('../../../vrcx/src/stores/location.js'),
        import('../../../vrcx/src/stores/settings/advanced.js'),
        import('../../../vrcx/src/stores/game.js'),
        import('../../../vrcx/src/stores/user.js'),
        import('../../../vrcx/src/stores/friend.js'),
        import('../../../vrcx/src/stores/instance.js'),
        import('../../../vrcx/src/stores/vr.js'),
        import('../../../vrcx/src/stores/notification/index.js'),
        import('../../../vrcx/src/stores/gameLog/index.js'),
        import('../../../vrcx/src/services/database/index.js'),
        import('../../../vrcx/src/services/watchState.js')
    ]);
    const advancedSettings = useAdvancedSettingsStore();
    const gameStore = useGameStore();
    const userStore = useUserStore();
    const friendStore = useFriendStore();
    const instanceStore = useInstanceStore();
    const vrStore = useVrStore();
    const notificationStore = useNotificationStore();
    const gameLogStore = useGameLogStore();
    return {
        saveMemory: () => saveLineMemory(gameLogStore, notificationStore),
        prefetch: (gameLog) => prefetchYouTube(advancedSettings, gameLog),
        gameLogDisabled: () => advancedSettings.gameLogDisabled === true,
        handleGameLogNotification: (gameLog) => notificationStore.handleGameLogNotification(gameLog),
        notificationsReady: () => watchState.isLoggedIn === true,
        addGameLogEntry,
        runLastLocationResetFlow,
        // The account the API world joins were recorded for, as the commit gate records them.
        currentUserId: () => dbVars.userId,
        parseRawGameLog: (dt, type, args) => gameLogService.parseRawGameLog(dt, type, args),
        locationStore: useLocationStore(),
        game: {
            runUpdateIsGameRunningFlow,
            gameStore,
            currentUser: () => userStore.currentUser,
            async storeLastSession(durationMs, offlineAt) {
                await Promise.all([
                    configRepository.setString('VRCX_lastGameSessionMs', String(durationMs)),
                    configRepository.setString('VRCX_lastGameOfflineAt', String(offlineAt))
                ]);
            },
            players: {
                isFriend: (userId) => friendStore.friends.has(userId),
                userIdByName: (displayName) =>
                    findUserByDisplayName(userStore.cachedUsers, displayName, userStore.cachedUserIdsByDisplayName)
                        ?.id ?? '',
                lookUp(userId) {
                    if (!userStore.cachedUsers.has(userId)) {
                        quietly(() => userRequest.getUser({ userId }));
                    }
                    if (!userStore.cachedProfiles.has(userId)) {
                        quietly(() => userRequest.getPublicProfile({ userId }));
                    }
                },
                loaded() {
                    runUpdateCurrentUserLocationFlow();
                    instanceStore.updateCurrentInstanceWorld();
                    vrStore.updateVRLastLocation();
                    instanceStore.getCurrentInstanceUserList();
                    userStore.applyUserDialogLocation();
                    instanceStore.applyWorldDialogInstances();
                    instanceStore.applyGroupDialogInstances();
                }
            }
        }
    };
}

/**
 * What upstream holds in memory that a line changes and a retry reads: the
 * video now playing and the last media URLs, which a retry would take for
 * the same video already stored, and the notifications the game-log source
 * pushed, which it would take for one already known. Put back when the line's
 * transaction does not commit.
 */
function saveLineMemory(gameLogStore: Record<string, any>, notificationStore: Record<string, any>): () => void {
    const nowPlaying = { ...gameLogStore.nowPlaying };
    const { lastVideoUrl, lastResourceloadUrl } = gameLogStore;
    const notifications = [...(notificationStore.notificationTable?.data ?? [])];
    const unseen = [...(notificationStore.unseenNotifications ?? [])];
    return () => {
        gameLogStore.nowPlaying = nowPlaying;
        gameLogStore.setLastVideoUrl(lastVideoUrl);
        gameLogStore.setLastResourceloadUrl(lastResourceloadUrl);
        if (notificationStore.notificationTable) {
            notificationStore.notificationTable.data = notifications;
        }
        notificationStore.unseenNotifications = unseen;
    };
}

/**
 * Starts a request without waiting, as upstream's loader does; a refused or failed lookup is the request layer's to
 * log.
 */
function quietly(request: () => unknown): void {
    void Promise.resolve()
        .then(request)
        .catch(() => {});
}

/**
 * Calls `onLoaded` once, when upstream reports the friends list loaded: at
 * once if it is. @returns A function that stops waiting
 */
function onFriendsLoaded(onLoaded: () => void): () => void {
    let stopped = false;
    let stop: (() => void) | null = null;
    void import('../../../vrcx/src/services/watchState.js').then(({ watchState }) => {
        if (stopped) {
            return;
        }
        stop = watch(
            () => watchState.isFriendsLoaded,
            (loaded) => {
                if (loaded) {
                    stop?.();
                    stopped = true;
                    onLoaded();
                }
            },
            { immediate: true }
        );
        if (stopped) {
            stop();
        }
    });
    return () => {
        stopped = true;
        stop?.();
    };
}

/** Resolves once upstream reports the friends list loaded, or after `timeoutMs`. @returns Whether it loaded */
function friendsLoaded(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            stop();
            resolve(false);
        }, timeoutMs);
        timer.unref?.();
        const stop = onFriendsLoaded(() => {
            clearTimeout(timer);
            resolve(true);
        });
    });
}

/**
 * Checks the close rules on a timer, and, once `watchAccount` has upstream's
 * user store, whenever the account's presence changes.
 */
function startCloseRules(channel: DeviceChannel) {
    let userStore: { currentUser: any } | null = null;
    const rules = new CloseRules({
        registry: channel.registry,
        sessions: channel.sessions,
        close: (deviceId, close, stillApplies) => channel.closeSession(deviceId, close, stillApplies),
        presence: () => presenceOf(userStore?.currentUser)
    }).start();
    let stopWatch: (() => void) | null = null;
    return {
        watchAccount(store: { currentUser: any }) {
            userStore = store;
            stopWatch?.();
            stopWatch = watch(
                () => [
                    store.currentUser?.$locationTag,
                    store.currentUser?.state,
                    store.currentUser?.presence?.platform
                ],
                () => void rules.check()
            );
        },
        stop() {
            stopWatch?.();
            rules.stop();
        }
    };
}

type CurrentInstancePublisher = { load(): Promise<void> };

/**
 * Makes the server's Current Instance store the snapshot's publisher, its
 * times those of the device lines it runs. Called once the stores exist and
 * before a session left open is restored, so the restore's game state reaches it.
 */
async function publishCurrentInstance(): Promise<CurrentInstancePublisher> {
    const { useCurrentInstanceStore } = await import('../../../vrcx/src/stores/currentInstance.js');
    const store = useCurrentInstanceStore();
    store.setClock(eventNow);
    store.setPublisher(true);
    return store;
}

/**
 * @param userRequest Upstream's `userRequest`, whose lookups a device line starts without waiting
 * @param gamelogChanged Tells clients the game log changed, when an API world join is replaced by a desktop's
 * @returns The channel for `createHttpServer`, `watchAccount` for upstream's user store once it exists, and `stop` for
 *   shutdown
 */
export function startDeviceIngest(
    sql: () => SQLiteContract,
    {
        sessionMinor,
        userRequest,
        gamelogChanged
    }: { sessionMinor: string | null; userRequest: Record<string, any>; gamelogChanged?: () => void }
): {
    channel: DeviceChannel;
    watchAccount(store: { currentUser: any }): void;
    publishCurrentInstance(): Promise<void>;
    restoreAtBoot(): Promise<void>;
    rebuildAfterSignIn(signedIn: boolean): Promise<void>;
    stop(): void;
} {
    installLookupBudget(new LookupBudget());
    guardIngestLookups(userRequest);
    let ingest: DeviceIngest;
    let currentInstance: CurrentInstancePublisher | null = null;
    const channel = createDeviceChannel(sql, {
        sessionMinor,
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql,
                upstream: () => loadUpstreamIngest(userRequest),
                holdFrames: holdIncomingFrames,
                releaseFrames: releaseIncomingFrames,
                gamelogChanged,
                apiRowToleranceMs: apiRowToleranceMs()
            });
            return ingest;
        }
    });
    const closeRules = startCloseRules(channel);
    // An open activity session counts as online only up to a desktop's last contact.
    useDeviceHorizon({
        registry: channel.registry,
        attached: (device) => channel.sessions.stateOf(device) === 'running'
    });
    const boot = createBootRestore(channel, () => ingest, { loaded: friendsLoaded, onLoaded: onFriendsLoaded });
    return {
        channel,
        watchAccount: (store) => closeRules.watchAccount(store),
        async publishCurrentInstance() {
            currentInstance = await publishCurrentInstance();
        },
        async restoreAtBoot() {
            await boot.restoreAtBoot();
            // After the restore: a snapshot stored as running, with no session restored, is published as offline.
            await currentInstance?.load();
        },
        rebuildAfterSignIn: (signedIn) => boot.rebuildAfterSignIn(signedIn),
        stop() {
            boot.stop();
            closeRules.stop();
            useDeviceHorizon(null);
        }
    };
}
