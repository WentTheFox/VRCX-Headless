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
 */
import type { SQLiteContract } from '../db/database.ts';
import { currentIngestContext } from '../ingest/context.ts';
import { log } from '../log.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import { recordApiRow } from './store.ts';

const LOCATION_WRITER = 'addGamelogLocationToDatabase';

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
export function apiRowRecorder(sql: SQLiteContract) {
    return async (method: string, result: unknown): Promise<void> => {
        if (method !== LOCATION_WRITER || currentCaller() !== SERVER_CALLER || currentIngestContext() !== null) {
            return;
        }
        const row = result as { rowId?: unknown; created_at?: unknown } | null | undefined;
        // No row when `INSERT OR IGNORE` stored nothing.
        if (typeof row?.rowId !== 'number' || row.rowId <= 0 || typeof row.created_at !== 'string') {
            return;
        }
        try {
            await recordApiRow(sql, { id: row.rowId, createdAt: row.created_at, kind: 'apiLocation' });
        } catch (err) {
            log.warn('Could not record a world join the server wrote', {
                message: err instanceof Error ? err.message : String(err)
            });
        }
    };
}
