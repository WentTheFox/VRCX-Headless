/**
 * Typed reads and writes of the device tables (`tables.ts`), through the
 * database the caller passes: the gateway under `serve`, so every statement
 * takes its place in the writer's queue and the current call's scope.
 *
 * A device row is written whole, in one statement, after the rows of the
 * line it records have settled: a row that moved the cursor before its line
 * was stored could skip that line on the next replay.
 */
import type { SQLiteContract } from '../db/database.ts';
import { log } from '../log.ts';
import { runAsServer } from '../rpc-caller.ts';
import { runAsSeparateCaller } from '../db/scopes.ts';

/** A world join the device's log wrote whose visit has not ended yet: its location, from the row's time. */
export type ReplayVisit = { location: string; from: string };

/** Where the next replay of a device's log picks up its parse context. */
export type ReplayContext = {
    location?: string | null;
    /** The world name, as upstream's `lastLocation.name` */
    name?: string | null;
    /** When the location was entered, in ms, as upstream's `lastLocation.date` */
    date?: number | null;
    /** The log file the context came from */
    file?: string | null;
    players?: unknown[];
    /** The user ids of the players who are friends */
    friends?: string[];
    /** The time of the newest line processed, which a play that ends unwatched is closed at */
    lastLineAt?: string | null;
    /** The time of a live `vrc-quit` line after the location: the play is ending */
    quitAt?: string | null;
    /** The visit an API world join to the same place may be replaced by, once it ends (`api-row-cleanup.ts`) */
    visit?: ReplayVisit | null;
};

/** The copies of each line, by hash, a replay on `stream` has matched against the cursor's `second`. */
export type ReplayMatched = {
    stream: string | null;
    second: string | null;
    /** The number of the last replayed line of the replay; the next one starts a new replay unless it follows it */
    through?: number | null;
    counts: Record<string, number>;
};

export type DeviceRecord = {
    id: string;
    name: string | null;
    platform: string | null;
    /** Milliseconds since the epoch, by the server's clock */
    lastContact: number | null;
    stream: string | null;
    lastN: number;
    nextN: number;
    /** The time of the newest line stored from this device, as game-log rows stamp it */
    cursorSecond: string | null;
    /** How many times each line, by hash, was processed in the cursor's second */
    cursorHashes: Record<string, number> | null;
    /** How many of each line in the cursor's second the current replay, on its stream, has matched against it */
    replayMatched: ReplayMatched | null;
    replayContext: ReplayContext | null;
    sessionOpen: boolean;
    /** The server MINOR that last wrote `sessionOpen` */
    sessionMinor: string | null;
    /** When the newest session's game started, by the device's clock: kept after it closes, which measures it */
    sessionStartedAt: string | null;
};

/** `threw`: upstream code threw on it; `storage`: its writes kept failing; `overflow`: its second was full. */
export type DeadLetterKind = 'threw' | 'storage' | 'overflow';

export type DeadLetter = {
    deviceId: string;
    stream: string | null;
    n: number | null;
    /** The line as received, stored as JSON */
    line: unknown;
    kind: DeadLetterKind;
    error: string | null;
    attempts?: number;
};

export type ApiRowKind = 'apiLocation' | 'serverClose';

/** How long a dead letter is kept. */
export const DEAD_LETTER_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** How long a server-close row id is kept: the reach of an unseen device's cursor. */
export const API_ROW_LIFETIME_MS = 24 * 60 * 60 * 1000;

export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const COLUMNS =
    'id, name, platform, last_contact, stream, last_n, next_n, cursor_second, ' +
    'replay_context, session_open, session_minor, cursor_hashes, session_started_at, replay_matched';

/** A stored JSON column, or null when it is empty or unreadable. */
function parseJson(text: unknown): any {
    if (typeof text !== 'string') {
        return null;
    }
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

function toRecord(row: any[]): DeviceRecord {
    return {
        id: row[0],
        name: row[1] ?? null,
        platform: row[2] ?? null,
        lastContact: row[3] ?? null,
        stream: row[4] ?? null,
        lastN: row[5],
        nextN: row[6],
        cursorSecond: row[7] ?? null,
        replayContext: parseJson(row[8]),
        sessionOpen: row[9] === 1,
        sessionMinor: row[10] ?? null,
        cursorHashes: parseJson(row[11]),
        sessionStartedAt: row[12] ?? null,
        replayMatched: parseJson(row[13])
    };
}

export async function getDevice(sql: SQLiteContract, id: string): Promise<DeviceRecord | null> {
    const rows = await sql.Execute(`SELECT ${COLUMNS} FROM device WHERE id = @id`, { '@id': id });
    return rows.length > 0 ? toRecord(rows[0]) : null;
}

export async function listDevices(sql: SQLiteContract): Promise<DeviceRecord[]> {
    const rows = await sql.Execute(`SELECT ${COLUMNS} FROM device ORDER BY id`);
    return rows.map(toRecord);
}

/** Writes every column of a device's row, creating it if it is new. */
export async function putDevice(sql: SQLiteContract, device: DeviceRecord): Promise<void> {
    await sql.ExecuteNonQuery(
        `INSERT OR REPLACE INTO device (${COLUMNS}) VALUES (@id, @name, @platform, @lastContact, @stream, ` +
            '@lastN, @nextN, @cursorSecond, @replayContext, @sessionOpen, @sessionMinor, @cursorHashes, ' +
            '@sessionStartedAt, @replayMatched)',
        {
            '@id': device.id,
            '@name': device.name,
            '@platform': device.platform,
            '@lastContact': device.lastContact,
            '@stream': device.stream,
            '@lastN': device.lastN,
            '@nextN': device.nextN,
            '@cursorSecond': device.cursorSecond,
            '@replayContext': device.replayContext === null ? null : JSON.stringify(device.replayContext),
            '@sessionOpen': device.sessionOpen ? 1 : 0,
            '@sessionMinor': device.sessionMinor,
            '@cursorHashes': device.cursorHashes === null ? null : JSON.stringify(device.cursorHashes),
            '@sessionStartedAt': device.sessionStartedAt,
            '@replayMatched': device.replayMatched === null ? null : JSON.stringify(device.replayMatched)
        }
    );
}

/** @returns Whether there was such a device */
export async function forgetDevice(sql: SQLiteContract, id: string): Promise<boolean> {
    return (await sql.ExecuteNonQuery('DELETE FROM device WHERE id = @id', { '@id': id })) > 0;
}

export async function addDeadLetter(sql: SQLiteContract, letter: DeadLetter, now: number = Date.now()): Promise<void> {
    await sql.ExecuteNonQuery(
        'INSERT INTO device_dead_letter (device_id, stream, n, line, kind, error, attempts, created_at) ' +
            'VALUES (@deviceId, @stream, @n, @line, @kind, @error, @attempts, @now)',
        {
            '@deviceId': letter.deviceId,
            '@stream': letter.stream,
            '@n': letter.n,
            '@line': JSON.stringify(letter.line ?? null),
            '@kind': letter.kind,
            '@error': letter.error,
            '@attempts': letter.attempts ?? 1,
            '@now': now
        }
    );
}

/**
 * Records a game-log row the server stamped with its own clock, for the
 * account signed in when it was written: the game-log tables are shared by
 * every account, and one account's log must not replace another's world
 * join. A row recorded already keeps its record.
 */
export async function recordApiRow(
    sql: SQLiteContract,
    row: { id: number; createdAt: string; kind: ApiRowKind; userId?: string | null }
): Promise<void> {
    await sql.ExecuteNonQuery(
        'INSERT OR IGNORE INTO device_api_location (id, created_at, kind, user_id) ' +
            'VALUES (@id, @createdAt, @kind, @userId)',
        { '@id': row.id, '@createdAt': row.createdAt, '@kind': row.kind, '@userId': row.userId ?? null }
    );
}

/**
 * Drops dead letters over 30 days old, a `serverClose` id after 24 hours, and,
 * at any age, a record whose row no longer exists.
 *
 * An `apiLocation` id is kept for as long as its row exists. Nothing in the
 * row itself says the server wrote it, and a session's instance is rebuilt
 * from the newest world join not recorded here (`rebuild.ts`): an old API
 * join whose record was dropped could be taken for the log's, and a visit
 * opened on it. One small row per API world join is the cost.
 */
export async function pruneDeviceTables(sql: SQLiteContract, now: number = Date.now()): Promise<void> {
    await sql.ExecuteNonQuery('DELETE FROM device_dead_letter WHERE created_at < @before', {
        '@before': now - DEAD_LETTER_LIFETIME_MS
    });
    await sql.ExecuteNonQuery('DELETE FROM device_api_location WHERE created_at < @before AND kind = @serverClose', {
        '@before': new Date(now - API_ROW_LIFETIME_MS).toJSON(),
        '@serverClose': 'serverClose'
    });
    await dropOrphanRecords(sql, 'apiLocation', 'gamelog_location');
    await dropOrphanRecords(sql, 'serverClose', 'gamelog_join_leave');
}

/**
 * Drops the records of `kind` whose row is gone (an API world join replaced by
 * the same visit from a log): they name nothing, and the id may come back on a
 * row a log wrote, since `gamelog_location` ids are not AUTOINCREMENT.
 */
async function dropOrphanRecords(sql: SQLiteContract, kind: ApiRowKind, table: string): Promise<void> {
    // Before upstream's migrations have run there is no table to match against.
    const exists = await sql.Execute("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = @table", {
        '@table': table
    });
    if (exists.length === 0) {
        return;
    }
    await sql.ExecuteNonQuery(
        `DELETE FROM device_api_location WHERE kind = @kind AND NOT EXISTS (SELECT 1 FROM ${table} AS row ` +
            'WHERE row.id = device_api_location.id AND row.created_at = device_api_location.created_at)',
        { '@kind': kind }
    );
}

/**
 * Prunes the device tables now and every hour, as the server's own
 * background work, until the returned function is called.
 */
export function startDevicePruning(
    sql: SQLiteContract,
    { now = Date.now, intervalMs = PRUNE_INTERVAL_MS }: { now?: () => number; intervalMs?: number } = {}
): () => void {
    const prune = () =>
        runAsServer(() =>
            runAsSeparateCaller(() =>
                pruneDeviceTables(sql, now()).catch((err) =>
                    log.warn('Could not prune the device tables', {
                        message: err instanceof Error ? err.message : String(err)
                    })
                )
            )
        );
    void prune();
    const timer = setInterval(() => void prune(), intervalMs);
    timer.unref();
    return () => clearInterval(timer);
}
