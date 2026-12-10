/**
 * Replaces the world joins the API path wrote with the same visits from a
 * desktop's log.
 *
 * With no session open, the server writes a world-join row from VRChat's API,
 * stamped with its own clock (`server/src/device/api-rows.ts` records its id).
 * When a PC's log later brings the same visit, ingest writes the log's row too,
 * and the visit would be in the table twice. So each log-stamped world join
 * opens a visit, kept with the device's replay context, from the row's time;
 * the visit ends at the device's next world join, at a `vrc-quit` line, at a
 * new log file, or when the game is reported stopped. Only then is the match
 * made: an API join to the same location stamped inside the visit, widened by
 * the tolerance on each side for the device's clock and the pipeline's lag, is
 * the same visit, and is deleted.
 *
 * The visit bounds the rule both ways: a Quest join to the same instance after
 * the PC's visit ended is another visit, and is kept; so is an API join no log
 * visit matches, the only record of play elsewhere.
 */
import type { SQLiteContract } from '../db/database.ts';
import type { ReplayVisit } from '../device/store.ts';
import { log } from '../log.ts';

/** The default tolerance on each side of a log visit, in seconds. */
export const DEFAULT_API_ROW_TOLERANCE_SECONDS = 60;

/**
 * The tolerance, from `VRCX_API_ROW_TOLERANCE_SECONDS`; a value that is not a number of seconds, 0 or more, gives the
 * default.
 */
export function apiRowToleranceMs(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.VRCX_API_ROW_TOLERANCE_SECONDS?.trim();
    const value = raw ? Number(raw) : Number.NaN;
    return (Number.isFinite(value) && value >= 0 ? value : DEFAULT_API_ROW_TOLERANCE_SECONDS) * 1000;
}

/** A log line's time in ms; LogWatcher's times carry a zone, the fixtures' do not and are read as UTC. */
function timeOf(dt: string): number {
    return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(dt) ? dt : `${dt}Z`);
}

/**
 * Matches an API world join to the visit: its id is recorded as the API's,
 * for the same row (ids can be reused) and the same account, and it is at the
 * visit's location within the widened span. Times are compared as times,
 * since a log's may carry no zone.
 */
const MATCH =
    'location = @location AND julianday(created_at) BETWEEN julianday(@from) AND julianday(@to) ' +
    'AND id IN (SELECT id FROM device_api_location WHERE kind = @kind AND user_id = @userId) ' +
    'AND created_at = (SELECT api.created_at FROM device_api_location AS api ' +
    'WHERE api.kind = @kind AND api.id = gamelog_location.id)';

/**
 * Deletes the API world joins a closed log visit replaces, and their records,
 * in one transaction: a row deleted with its record left behind could not be
 * told from a log's row reusing its id, and a retry would find nothing to
 * delete and tell no client.
 *
 * @param to When the visit ended
 * @param userId The account whose log the visit is
 * @returns How many rows and records were deleted
 */
export async function removeApiJoinsInVisit(
    sql: SQLiteContract,
    visit: ReplayVisit,
    to: string,
    toleranceMs: number,
    userId: string
): Promise<{ rows: number; records: number }> {
    const start = timeOf(visit.from);
    const end = timeOf(to);
    if (!visit.location || !userId || !Number.isFinite(start) || !Number.isFinite(end)) {
        return { rows: 0, records: 0 };
    }
    // A device clock set back mid-visit leaves its end before its start; the span is still the two times.
    const from = new Date(Math.min(start, end) - toleranceMs).toJSON();
    const until = new Date(Math.max(start, end) + toleranceMs).toJSON();
    await sql.ExecuteNonQuery('BEGIN IMMEDIATE');
    try {
        const deleted = await sql.Execute(`DELETE FROM gamelog_location WHERE ${MATCH} RETURNING id`, {
            '@location': visit.location,
            '@from': from,
            '@to': until,
            '@kind': 'apiLocation',
            '@userId': userId
        });
        const ids = deleted.map((row) => Number(row[0]));
        let records = 0;
        if (ids.length > 0) {
            const params: Record<string, unknown> = { '@kind': 'apiLocation' };
            ids.forEach((id, i) => {
                params[`@id${i}`] = id;
            });
            const list = ids.map((_, i) => `@id${i}`).join(', ');
            records = await sql.ExecuteNonQuery(
                `DELETE FROM device_api_location WHERE kind = @kind AND id IN (${list})`,
                params
            );
        }
        await sql.ExecuteNonQuery('COMMIT');
        return { rows: ids.length, records };
    } catch (err) {
        await Promise.resolve(sql.ExecuteNonQuery('ROLLBACK')).catch(() => {});
        throw err;
    }
}

export type ApiRowCleanup = {
    /** Ends a log visit at `to`, deleting the API world joins it replaces; clients are told the game log changed. */
    closeVisit(visit: ReplayVisit | null | undefined, to: string, userId: string | null | undefined): Promise<void>;
};

/**
 * @param changed Tells clients the game log changed, once what was deleted is stored
 */
export function createApiRowCleanup({
    sql,
    changed,
    toleranceMs = apiRowToleranceMs()
}: {
    sql: () => SQLiteContract;
    changed?: () => void;
    toleranceMs?: number;
}): ApiRowCleanup {
    return {
        async closeVisit(visit, to, userId) {
            if (!visit || !userId) {
                return;
            }
            const removed = await removeApiJoinsInVisit(sql(), visit, to, toleranceMs, userId);
            if (removed.rows === 0 && removed.records === 0) {
                return;
            }
            log.info('World joins from the API replaced by the log', { location: visit.location, rows: removed.rows });
            changed?.();
        }
    };
}
