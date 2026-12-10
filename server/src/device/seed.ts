/**
 * Which instance a device's session starts in when it opens. Opening must
 * never load the instance of an earlier play: the first world change would
 * then end it, writing a "left" row for every player re-added from the old
 * visit, with a time of days, and overwriting the old visit's stored length.
 *
 * In order:
 *
 * 1. **The replay context**, when its location came from the play now running: the device's newest log file, with no
 *    `vrc-quit` line after the location. That is the case after a first connect with the game running, and after a
 *    reconnect that follows a close by a rule: the lines just processed are this play's.
 * 2. **The database**, for a start the device saw happen (not an `initial` event, whose time is when the reader looked),
 *    when the newest location row a device's log wrote is at or after the start. The instance is then rebuilt from the
 *    stored rows.
 * 3. **Otherwise nothing**: the session starts with no instance, as upstream's does on a game start, and the first world
 *    the log shows sets it.
 *
 * The decision is logged and kept for health, and device ingest applies it
 * as the session opens: the context's instance and players are copied into
 * upstream's `lastLocation`, or the instance is rebuilt from the stored rows,
 * or `lastLocation` stays empty and the context is cleared without writing.
 */
import type { SQLiteContract } from '../db/database.ts';
import { BEFORE_CURSOR_END } from './rebuild.ts';
import type { ReplayContext } from './store.ts';

export type SeedRule = 'context' | 'database' | 'nothing';

export type SeedDecision = { rule: SeedRule; reason: string };

/**
 * The `created_at` of the newest `gamelog_location` row a device's log wrote:
 * highest id first, as upstream reads its newest rows, skipping the world
 * joins the API path stamped with the server's clock. Only rows of lines the
 * server has processed count, as for the rebuild (`rebuild.ts`).
 *
 * @param cursor The device's cursor second; null when none of its lines is processed
 */
export async function newestDeviceLocationAt(sql: SQLiteContract, cursor: string | null): Promise<string | null> {
    if (cursor === null) {
        return null;
    }
    const rows = await sql.Execute(
        'SELECT created_at FROM gamelog_location WHERE NOT EXISTS (SELECT 1 FROM device_api_location AS api ' +
            'WHERE api.kind = @kind AND api.id = gamelog_location.id AND api.created_at = gamelog_location.created_at) ' +
            `AND ${BEFORE_CURSOR_END} ORDER BY id DESC LIMIT 1`,
        { '@kind': 'apiLocation', '@cursor': cursor }
    );
    return rows.length > 0 && typeof rows[0][0] === 'string' ? rows[0][0] : null;
}

/**
 * @param open.context The device's replay context as the open finds it
 * @param open.initial Whether the open came from an `initial` event or the keep-alive backstop, whose time is not the
 *   game's start
 * @param open.at When the game started, as the device reported it
 * @param newestLocationAt Reads the newest location row a device's log wrote; asked only when rule 2 can apply
 */
export async function decideSeed(
    open: { context: ReplayContext | null; initial: boolean; at: string },
    newestLocationAt: () => Promise<string | null>
): Promise<SeedDecision> {
    const { context } = open;
    if (context?.location) {
        // A new log file or a `vrc-quit` line ends the context's play, so a location still held is from the newest
        // file; a live `vrc-quit` is only marked, since the stop that follows ends the play at its exact time.
        if (context.quitAt) {
            return { rule: 'nothing', reason: `the play in ${context.file ?? 'the log'} quit at ${context.quitAt}` };
        }
        return { rule: 'context', reason: `the replay holds ${context.location} from ${context.file ?? 'the log'}` };
    }
    if (open.initial) {
        return { rule: 'nothing', reason: 'the replay holds no location, and the start time is not known' };
    }
    const newest = await newestLocationAt();
    if (newest !== null && Date.parse(newest) >= Date.parse(open.at)) {
        return { rule: 'database', reason: `a location stored at ${newest}, at or after the start at ${open.at}` };
    }
    return { rule: 'nothing', reason: 'no location stored since the start' };
}
