/**
 * The fork-owned tables of the device channel, created by the server as it
 * creates `cookies`: upstream's migrations know nothing of them, and an older
 * server ignores them.
 *
 * - `device`: one row per desktop that has said hello, kept until it is forgotten. Its cursor is where the desktop's log
 *   replay resumes, matched by time: `cursor_second`, the time of the newest line the server has processed, and
 *   `cursor_hashes`, the lines already processed in that second, by hash (a JSON object of hash to count).
 *   `cursor_second` stays whatever the cursor becomes: the pruning of `device_api_location` compares rows against it.
 *   `replay_matched` is how many of each line in the cursor's second the current replay has matched (a JSON object of
 *   its stream, second and counts), so a replay interrupted by a restart goes on counting where it was.
 *   `session_started_at` is when the newest session's game started, by the device's clock, so a session restored after
 *   a restart still has its length. Both are added to an older table at start. A table made before the cursor was
 *   chosen also has a `cursor_positions` column, which nothing reads.
 * - `device_dead_letter`: a line the server could not process, kept 30 days so an operator can see what was lost and why.
 * - `device_api_location`: game-log rows the server stamped with its own clock rather than a log's. `apiLocation` is a
 *   world join the API path wrote (a `gamelog_location` id); `serverClose` is a "left" row of a session the server
 *   closed itself (a `gamelog_join_leave` id). The two kinds number different tables, so the key is the pair. `user_id`
 *   is the account signed in when the row was written (null in a record from before it was kept); only that account's
 *   log replaces its world joins. Added to an older table at start.
 */
import type { SQLiteContract } from '../db/database.ts';

const CREATE_DEVICE =
    'CREATE TABLE IF NOT EXISTS `device` (`id` TEXT PRIMARY KEY, `name` TEXT, `platform` TEXT, ' +
    '`last_contact` INTEGER, `stream` TEXT, `last_n` INTEGER NOT NULL DEFAULT 0, ' +
    '`next_n` INTEGER NOT NULL DEFAULT 1, `cursor_second` TEXT, ' +
    '`replay_context` TEXT, `session_open` INTEGER NOT NULL DEFAULT 0, `session_minor` TEXT, `cursor_hashes` TEXT, ' +
    '`session_started_at` TEXT, `replay_matched` TEXT)';

const CREATE_DEAD_LETTER =
    'CREATE TABLE IF NOT EXISTS `device_dead_letter` (`id` INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    '`device_id` TEXT NOT NULL, `stream` TEXT, `n` INTEGER, `line` TEXT, `kind` TEXT NOT NULL, ' +
    '`error` TEXT, `attempts` INTEGER NOT NULL DEFAULT 1, `created_at` INTEGER NOT NULL)';

const CREATE_API_LOCATION =
    'CREATE TABLE IF NOT EXISTS `device_api_location` (`id` INTEGER NOT NULL, ' +
    '`created_at` TEXT NOT NULL, `kind` TEXT NOT NULL, `user_id` TEXT, PRIMARY KEY (`kind`, `id`))';

/** Creates the three tables if they are missing; safe to run at every start. */
export async function ensureDeviceTables(sql: SQLiteContract): Promise<void> {
    await sql.ExecuteNonQuery(CREATE_DEVICE);
    const columns = await sql.Execute('PRAGMA table_info(`device`)');
    for (const added of ['session_started_at', 'replay_matched']) {
        if (!columns.some((column) => column[1] === added)) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- two columns at most, once
            await sql.ExecuteNonQuery(`ALTER TABLE \`device\` ADD COLUMN \`${added}\` TEXT`);
        }
    }
    await sql.ExecuteNonQuery(CREATE_DEAD_LETTER);
    await sql.ExecuteNonQuery(CREATE_API_LOCATION);
    const apiColumns = await sql.Execute('PRAGMA table_info(`device_api_location`)');
    if (!apiColumns.some((column) => column[1] === 'user_id')) {
        await sql.ExecuteNonQuery('ALTER TABLE `device_api_location` ADD COLUMN `user_id` TEXT');
    }
}
