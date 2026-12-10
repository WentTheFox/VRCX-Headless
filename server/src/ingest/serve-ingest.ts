/**
 * Device ingest as `serve` runs it: the device channel with the ingest sink,
 * the dry run's comparator, the lookup budget, the pipeline frame hold, and
 * the rules that close a session its device cannot close itself. While the
 * desktop is still the writer of game-log rows, ingest is a dry run.
 */
import { watch } from 'vue';

import type { SQLiteContract } from '../db/database.ts';
import { createDeviceChannel, type DeviceChannel } from '../device/channel.ts';
import { CloseRules, presenceOf } from '../device/close-rules.ts';
import { holdIncomingFrames, releaseIncomingFrames } from '../globals.ts';
import { createDeviceIngest, type UpstreamIngest } from './device-ingest.ts';
import { DryRunComparator, setDryRunComparator } from './dry-run.ts';
import { guardIngestLookups, installLookupBudget, LookupBudget } from './lookup-budget.ts';

/** Upstream's game-log entry points and its location and game stores, loaded when the first line arrives. */
async function loadUpstreamIngest(): Promise<UpstreamIngest> {
    const [
        { addGameLogEntry },
        { runLastLocationResetFlow },
        { default: gameLogService },
        { useLocationStore },
        { useAdvancedSettingsStore }
    ] = await Promise.all([
        import('../../../vrcx/src/coordinators/gameLogCoordinator.js'),
        import('../../../vrcx/src/coordinators/locationCoordinator.js'),
        import('../../../vrcx/src/services/gameLog.js'),
        import('../../../vrcx/src/stores/location.js'),
        import('../../../vrcx/src/stores/settings/advanced.js')
    ]);
    const advancedSettings = useAdvancedSettingsStore();
    return {
        gameLogDisabled: () => advancedSettings.gameLogDisabled === true,
        addGameLogEntry,
        runLastLocationResetFlow,
        parseRawGameLog: (dt, type, args) => gameLogService.parseRawGameLog(dt, type, args),
        locationStore: useLocationStore()
    };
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
): { channel: DeviceChannel; watchAccount(store: { currentUser: any }): void; stop(): void } {
    const comparator = new DryRunComparator().start();
    setDryRunComparator(comparator);
    installLookupBudget(new LookupBudget());
    guardIngestLookups(userRequest);
    const channel = createDeviceChannel(sql, {
        sessionMinor,
        sink: (sessions) =>
            createDeviceIngest({
                sessions,
                sql,
                upstream: loadUpstreamIngest,
                dryRun: true,
                holdFrames: holdIncomingFrames,
                releaseFrames: releaseIncomingFrames
            })
    });
    const closeRules = startCloseRules(channel);
    return {
        channel,
        watchAccount: (store) => closeRules.watchAccount(store),
        stop() {
            closeRules.stop();
            comparator.stop();
        }
    };
}
