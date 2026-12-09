/**
 * The Activity tab's cached tables (`<user>_activity_sessions_v2`,
 * `_activity_sync_state_v2`, `_activity_bucket_cache_v2`): built sessions and
 * heatmap/overlap buckets, all derived from `gamelog_location` and
 * `feed_online_offline`, and rebuilt from them the next time a dialog asks.
 *
 * Upstream reuses a saved row as long as its source cursor still matches, so a
 * change to how sessions are built or counted (the fork's edits to
 * `src/shared/utils/activityEngine.js`) would otherwise leave every friend
 * with no new events on the old numbers indefinitely. `serve` therefore
 * clears the tables once whenever {@link ACTIVITY_SESSION_RULES} differs from
 * the value stored with the database.
 */
import { log } from './log.ts';

/**
 * Bump this whenever an edit to `activityEngine.js` changes the sessions or
 * the counts it produces from the same events.
 *
 * - `2026-12-08`: observed sessions are counted whole; only inferred lengths keep the 8 h cap.
 */
export const ACTIVITY_SESSION_RULES = '2026-12-08';

/** The `configRepository` key the rules the tables were built with are stored under. */
export const ACTIVITY_SESSION_RULES_KEY = 'VRCXHeadless_ActivitySessionRules';

/**
 * Empties every activity cache table, for every user.
 */
export async function clearActivityCache(
    sql: import('./db/database.ts').SQLiteContract
): Promise<{ name: string; cleared: number }[]> {
    const rows = await sql.Execute(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND (" +
            "name LIKE '%\\_activity_sessions_v2' ESCAPE '\\' OR " +
            "name LIKE '%\\_activity_sync_state_v2' ESCAPE '\\' OR " +
            "name LIKE '%\\_activity_bucket_cache_v2' ESCAPE '\\'" +
            ')'
    );
    const cleared: { name: string; cleared: number }[] = [];
    for (const [table] of rows) {
        const name = String(table);
        const quoted = `"${name.replaceAll('"', '""')}"`;
        cleared.push({ name, cleared: Number(await sql.ExecuteNonQuery(`DELETE FROM ${quoted}`)) });
    }
    return cleared;
}

/**
 * Clears the activity cache once if it was built under other rules. Run
 * before the stores load, so nothing holds the old rows in memory.
 *
 * @returns Whether it was cleared
 */
export async function resetActivityCacheIfRulesChanged(handle: {
    sql: import('./db/database.ts').SQLiteContract;
    configRepository: any;
}): Promise<boolean> {
    const stored = await handle.configRepository.getString(ACTIVITY_SESSION_RULES_KEY, '');
    if (stored === ACTIVITY_SESSION_RULES) {
        return false;
    }
    const cleared = await clearActivityCache(handle.sql);
    await handle.configRepository.setString(ACTIVITY_SESSION_RULES_KEY, ACTIVITY_SESSION_RULES);
    const rows = cleared.reduce((total, table) => total + table.cleared, 0);
    log.info(
        `Activity session rules changed (${stored || 'none recorded'} -> ${ACTIVITY_SESSION_RULES}): ` +
            `cleared ${rows} cached activity row(s); they rebuild when each dialog is next opened`
    );
    return true;
}
