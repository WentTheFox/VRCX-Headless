/**
 * The fork-owned tables of the device channel, created by the server as it
 * creates `cookies`: upstream's migrations know nothing of them, and an older
 * server ignores them.
 *
 * - `device`: one row per desktop that has said hello, kept until it is forgotten. Its cursor is where the desktop's log
 *   replay resumes: a byte position per log file (`cursor_positions`, JSON object of file name to offset), plus
 *   `cursor_second`, the time of the last line the server has, which the pruning of `device_api_location` compares rows
 *   against. Until a position cursor is adopted the replay is matched by time: `cursor_hashes` counts the lines, by
 *   hash, already processed in that second (a JSON object of hash to count).
 * - `device_dead_letter`: a line the server could not process, kept 30 days so an operator can see what was lost and why.
 * - `device_api_location`: game-log rows the server stamped with its own clock rather than a log's. `apiLocation` is a
 *   world join the API path wrote (a `gamelog_location` id); `serverClose` is a "left" row of a session the server
 *   closed itself (a `gamelog_join_leave` id). The two kinds number different tables, so the key is the pair.
 */
import type { SQLiteContract } from '../db/database.ts';

const CREATE_DEVICE =
    'CREATE TABLE IF NOT EXISTS `device` (`id` TEXT PRIMARY KEY, `name` TEXT, `platform` TEXT, ' +
    '`last_contact` INTEGER, `stream` TEXT, `last_n` INTEGER NOT NULL DEFAULT 0, ' +
    '`next_n` INTEGER NOT NULL DEFAULT 1, `cursor_second` TEXT, `cursor_positions` TEXT, ' +
    '`replay_context` TEXT, `session_open` INTEGER NOT NULL DEFAULT 0, `session_minor` TEXT, `cursor_hashes` TEXT)';

const CREATE_DEAD_LETTER =
    'CREATE TABLE IF NOT EXISTS `device_dead_letter` (`id` INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    '`device_id` TEXT NOT NULL, `stream` TEXT, `n` INTEGER, `line` TEXT, `kind` TEXT NOT NULL, ' +
    '`error` TEXT, `attempts` INTEGER NOT NULL DEFAULT 1, `created_at` INTEGER NOT NULL)';

const CREATE_API_LOCATION =
    'CREATE TABLE IF NOT EXISTS `device_api_location` (`id` INTEGER NOT NULL, ' +
    '`created_at` TEXT NOT NULL, `kind` TEXT NOT NULL, PRIMARY KEY (`kind`, `id`))';

/** Creates the three tables if they are missing; safe to run at every start. */
export async function ensureDeviceTables(sql: SQLiteContract): Promise<void> {
    await sql.ExecuteNonQuery(CREATE_DEVICE);
    // A `device` table made before the column was added gets it; nothing older than that was released.
    const columns = await sql.Execute("SELECT name FROM pragma_table_info('device')");
    if (!columns.some((row) => row[0] === 'cursor_hashes')) {
        await sql.ExecuteNonQuery('ALTER TABLE `device` ADD COLUMN `cursor_hashes` TEXT');
    }
    await sql.ExecuteNonQuery(CREATE_DEAD_LETTER);
    await sql.ExecuteNonQuery(CREATE_API_LOCATION);
}
