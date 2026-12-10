/**
 * Device ingest as `serve` runs it: the device channel with the ingest sink,
 * the dry run's comparator, the lookup budget and the pipeline frame hold.
 * While the desktop is still the writer of game-log rows, ingest is a dry run.
 */
import type { SQLiteContract } from '../db/database.ts';
import { createDeviceChannel, type DeviceChannel } from '../device/channel.ts';
import { holdIncomingFrames, releaseIncomingFrames } from '../globals.ts';
import { createDeviceIngest, type UpstreamIngest } from './device-ingest.ts';
import { DryRunComparator, setDryRunComparator } from './dry-run.ts';
import { guardIngestLookups, installLookupBudget, LookupBudget } from './lookup-budget.ts';

/** Upstream's game-log entry points and its location and game stores, loaded when the first line arrives. */
async function loadUpstreamIngest(): Promise<UpstreamIngest> {
    const [{ addGameLogEntry }, { default: gameLogService }, { useLocationStore }, { useGameStore }] =
        await Promise.all([
            import('../../../vrcx/src/coordinators/gameLogCoordinator.js'),
            import('../../../vrcx/src/services/gameLog.js'),
            import('../../../vrcx/src/stores/location.js'),
            import('../../../vrcx/src/stores/game.js')
        ]);
    return {
        addGameLogEntry,
        parseRawGameLog: (dt, type, args) => gameLogService.parseRawGameLog(dt, type, args),
        locationStore: useLocationStore(),
        gameStore: useGameStore()
    };
}

/**
 * @param userRequest Upstream's `userRequest`, whose lookups a device line starts without waiting
 * @returns The channel for `createHttpServer`, and `stop` for shutdown
 */
export function startDeviceIngest(
    sql: () => SQLiteContract,
    { sessionMinor, userRequest }: { sessionMinor: string | null; userRequest: Record<string, any> }
): { channel: DeviceChannel; stop(): void } {
    const comparator = new DryRunComparator().start();
    setDryRunComparator(comparator);
    installLookupBudget(new LookupBudget());
    guardIngestLookups(userRequest);
    const channel = createDeviceChannel(sql, {
        sessionMinor,
        sink: (seat) =>
            createDeviceIngest({
                seat,
                sql,
                upstream: loadUpstreamIngest,
                dryRun: true,
                holdFrames: holdIncomingFrames,
                releaseFrames: releaseIncomingFrames
            })
    });
    return {
        channel,
        stop() {
            comparator.stop();
        }
    };
}
