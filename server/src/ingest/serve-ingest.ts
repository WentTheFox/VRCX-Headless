/**
 * Device ingest as `serve` runs it: the device channel with the ingest sink,
 * the dry run's comparator, the lookup budget, the pipeline frame hold, the
 * rules that close a session its device cannot close itself, and a session
 * left open across a restart. While the desktop is still the writer of
 * game-log rows, ingest is a dry run.
 */
import { watch } from 'vue';

import type { SQLiteContract } from '../db/database.ts';
import { createDeviceChannel, type DeviceChannel } from '../device/channel.ts';
import { CloseRules, presenceOf } from '../device/close-rules.ts';
import type { DeviceEntry } from '../device/registry.ts';
import { holdIncomingFrames, releaseIncomingFrames } from '../globals.ts';
import { log } from '../log.ts';
import { createDeviceIngest, type DeviceIngest, type UpstreamIngest } from './device-ingest.ts';
import { DryRunComparator, setDryRunComparator } from './dry-run.ts';
import { guardIngestLookups, installLookupBudget, LookupBudget } from './lookup-budget.ts';

/** How long a restored session's rebuild waits for the friends list, which marks who in the instance is a friend. */
const FRIENDS_WAIT_MS = 60_000;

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
        { useVrStore }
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
        import('../../../vrcx/src/stores/vr.js')
    ]);
    const advancedSettings = useAdvancedSettingsStore();
    const gameStore = useGameStore();
    const userStore = useUserStore();
    const friendStore = useFriendStore();
    const instanceStore = useInstanceStore();
    const vrStore = useVrStore();
    return {
        gameLogDisabled: () => advancedSettings.gameLogDisabled === true,
        addGameLogEntry,
        runLastLocationResetFlow,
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
 * Starts a request without waiting, as upstream's loader does; a refused or failed lookup is the request layer's to
 * log.
 */
function quietly(request: () => unknown): void {
    void Promise.resolve()
        .then(request)
        .catch(() => {});
}

/** Resolves once upstream reports the friends list loaded, or after `timeoutMs`. */
async function friendsLoaded(timeoutMs: number): Promise<void> {
    const { watchState } = await import('../../../vrcx/src/services/watchState.js');
    if (watchState.isFriendsLoaded) {
        return;
    }
    await new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timer);
            stop();
            resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        timer.unref?.();
        const stop = watch(
            () => watchState.isFriendsLoaded,
            (loaded) => {
                if (loaded) {
                    done();
                }
            }
        );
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

/**
 * @param userRequest Upstream's `userRequest`, whose lookups a device line starts without waiting
 * @returns The channel for `createHttpServer`, `watchAccount` for upstream's user store once it exists, and `stop` for
 *   shutdown
 */
export function startDeviceIngest(
    sql: () => SQLiteContract,
    { sessionMinor, userRequest }: { sessionMinor: string | null; userRequest: Record<string, any> }
): {
    channel: DeviceChannel;
    watchAccount(store: { currentUser: any }): void;
    restoreAtBoot(): Promise<void>;
    rebuildAfterSignIn(signedIn: boolean): Promise<void>;
    stop(): void;
} {
    const comparator = new DryRunComparator().start();
    setDryRunComparator(comparator);
    installLookupBudget(new LookupBudget());
    guardIngestLookups(userRequest);
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(sql, {
        sessionMinor,
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql,
                upstream: () => loadUpstreamIngest(userRequest),
                dryRun: true,
                holdFrames: holdIncomingFrames,
                releaseFrames: releaseIncomingFrames
            });
            return ingest;
        }
    });
    const closeRules = startCloseRules(channel);
    // A session left open across a restart, until its instance is rebuilt.
    let restored: DeviceEntry | null = null;
    const rebuilt = Promise.withResolvers<void>();
    return {
        channel,
        watchAccount: (store) => closeRules.watchAccount(store),
        async restoreAtBoot() {
            restored = await ingest.restoreAtBoot(channel.registry);
            if (restored === null) {
                rebuilt.resolve();
                return;
            }
            // No line is processed before the instance it belongs to is back.
            channel.holdUntil(rebuilt.promise);
        },
        async rebuildAfterSignIn(signedIn) {
            if (restored === null) {
                return;
            }
            const device = restored;
            try {
                if (signedIn) {
                    await friendsLoaded(FRIENDS_WAIT_MS);
                }
                await channel.inTurn(device.id, () => ingest.rebuildSession(device));
            } catch (err) {
                log.warn('Could not rebuild the instance of a device session left open', {
                    deviceId: device.id,
                    message: err instanceof Error ? err.message : String(err)
                });
            } finally {
                rebuilt.resolve();
            }
        },
        stop() {
            closeRules.stop();
            comparator.stop();
        }
    };
}
