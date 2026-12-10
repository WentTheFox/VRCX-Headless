/**
 * Records each world join the server writes from VRChat's API rather than
 * from a desktop's log. Such a row is stamped with the server's clock, a
 * little after the game logged the same join, so it must neither set an
 * unseen device's replay cursor (`cursor-query.ts`) nor survive once the
 * desktop's log brings the same visit with its own time.
 *
 * Today every such row is written by upstream's location flow
 * (`runSetCurrentUserLocationFlow`) as the server's own work. A desktop's
 * rows arrive as an RPC caller, and a line the server ingests from a
 * device's log runs in an ingest context; neither is recorded.
 *
 * The "left" rows of a session the server closed at its own time (a close
 * rule, or the seat released) are recorded too, with kind `serverClose`: they
 * are not the device's log either, and must not set its cursor.
 */
import type { SQLiteContract } from '../db/database.ts';
import { currentIngestContext } from '../ingest/context.ts';
import { log } from '../log.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import { recordApiRow } from './store.ts';

const LOCATION_WRITER = 'addGamelogLocationToDatabase';

const JOIN_LEAVE_WRITERS = new Set(['addGamelogJoinLeaveBulk', 'addGamelogJoinLeaveToDatabase']);

type WrittenRow = { rowId?: unknown; created_at?: unknown; type?: unknown } | null | undefined;

/** The id and time of a row the write stored; none when `INSERT OR IGNORE` stored nothing. */
function storedRow(row: WrittenRow): { id: number; createdAt: string } | null {
    if (typeof row?.rowId !== 'number' || row.rowId <= 0 || typeof row.created_at !== 'string') {
        return null;
    }
    return { id: row.rowId, createdAt: row.created_at };
}

/**
 * The commit gate's `afterWrite`: records the row in the same database scope
 * as the write. A failure is logged, not thrown: the row is stored already,
 * and upstream's flow must not fail for the fork's bookkeeping.
 *
 * Not in the row's transaction: upstream's location flow writes outside one,
 * and opening one around its insert would change how its statements queue.
 * A crash between the two leaves one API join unrecorded, which costs at most
 * what the record prevents, for that one visit: an unseen device's replay may
 * start after its log's join, and the API row is kept beside the log's.
 */
export function apiRowRecorder(sql: SQLiteContract, userId: () => string | null = () => null) {
    return async (method: string, result: unknown): Promise<void> => {
        if (currentCaller() !== SERVER_CALLER) {
            return;
        }
        const ingest = currentIngestContext();
        if (ingest?.serverClose === true && JOIN_LEAVE_WRITERS.has(method)) {
            const rows = (Array.isArray(result) ? result : [result]) as WrittenRow[];
            const left = rows.filter((row) => row?.type === 'OnPlayerLeft').map(storedRow);
            await record(sql, left, 'serverClose', userId(), 'Could not record a "left" row the server stamped');
            return;
        }
        if (method !== LOCATION_WRITER || ingest !== null) {
            return;
        }
        await record(
            sql,
            [storedRow(result)],
            'apiLocation',
            userId(),
            'Could not record a world join the server wrote'
        );
    };
}

async function record(
    sql: SQLiteContract,
    rows: ({ id: number; createdAt: string } | null)[],
    kind: 'apiLocation' | 'serverClose',
    userId: string | null,
    failure: string
): Promise<void> {
    for (const row of rows) {
        if (row === null) {
            continue;
        }
        try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- a handful of rows, in the write's own scope
            await recordApiRow(sql, { ...row, kind, userId });
        } catch (err) {
            log.warn(failure, { message: err instanceof Error ? err.message : String(err) });
        }
    }
}
