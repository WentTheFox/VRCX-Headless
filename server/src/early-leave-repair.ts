/**
 * Repairs your own "left" rows that a false session close cut short, once.
 *
 * Releases up to v20261114.25.0 read the account's own `state`, which
 * VRChat's `/auth/user` always reports as offline, as proof that the game had
 * ended, and closed every desktop's session some minutes after it opened
 * (`device/close-rules.ts`). The close wrote a "left" row for everyone in the
 * instance, stamped with the server's clock, while the log went on and later
 * gave the location its real length. So the account's own stay ends where the
 * location does, and the row is moved there.
 *
 * The other players' rows are left as they are: their lines were processed
 * with nobody in the instance and stored nothing, so the database does not say
 * when they left.
 */
import type { DatabaseHandle } from './db/database.ts';
import { log } from './log.ts';

export const EARLY_LEAVE_REPAIR_KEY = 'VRCXHeadless_EarlyLeaveRepair';

/** The device channel's first day: no earlier row can come from a session close. */
const SINCE = '2026-12-10';

/** A stay shorter than its location by less than this is an ordinary leave. */
const MIN_CUT_MS = 60_000;

/**
 * The account's "left" rows, with the newest log-written location before each.
 * A row of a log line has whole seconds; one with milliseconds is the
 * server's.
 */
const CUT_STAYS = `
    SELECT j.id, j.created_at, j.time, l.created_at, l.time
    FROM gamelog_join_leave AS j
    JOIN gamelog_location AS l ON l.id = (
        SELECT g.id FROM gamelog_location AS g
        WHERE g.location = j.location AND julianday(g.created_at) <= julianday(j.created_at)
            AND NOT EXISTS (SELECT 1 FROM device_api_location AS api
                WHERE api.kind = 'apiLocation' AND api.id = g.id AND api.created_at = g.created_at)
        ORDER BY g.id DESC LIMIT 1
    )
    WHERE j.type = 'OnPlayerLeft' AND j.user_id = @userId AND j.created_at >= @since
        AND j.created_at NOT LIKE '%.000Z'
        AND NOT EXISTS (SELECT 1 FROM gamelog_join_leave AS again
            WHERE again.location = j.location AND again.user_id = j.user_id AND again.id != j.id
                AND julianday(again.created_at) > julianday(j.created_at)
                AND julianday(again.created_at) < julianday(l.created_at) + l.time / 86400000.0)`;

/**
 * Run at `serve` start, before anything writes the game log.
 *
 * @returns How many rows were moved
 */
export async function repairEarlyLeaves(handle: Pick<DatabaseHandle, 'sql' | 'configRepository'>): Promise<number> {
    const { sql, configRepository } = handle;
    if (await configRepository.getBool(EARLY_LEAVE_REPAIR_KEY, false)) {
        return 0;
    }
    const userId = await configRepository.getString('lastUserLoggedIn', '');
    if (!userId) {
        // Nobody to repair for yet; a later start looks again.
        return 0;
    }
    const rows = await sql.Execute(CUT_STAYS, { '@userId': userId, '@since': SINCE });
    let repaired = 0;
    for (const [id, leftAt, stayed, startedAt, lasted] of rows) {
        const end = Date.parse(startedAt) + Number(lasted);
        const cut = end - Date.parse(leftAt);
        if (!(cut >= MIN_CUT_MS)) {
            continue;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- a handful of rows, once
        await sql.ExecuteNonQuery(
            'UPDATE OR IGNORE gamelog_join_leave SET created_at = @createdAt, time = @time WHERE id = @id',
            { '@createdAt': new Date(end).toJSON(), '@time': Number(stayed) + cut, '@id': id }
        );
        repaired++;
    }
    await configRepository.setBool(EARLY_LEAVE_REPAIR_KEY, true);
    if (repaired > 0) {
        log.info('Repaired stays that a false session close had cut short', { rows: repaired });
    }
    return repaired;
}
