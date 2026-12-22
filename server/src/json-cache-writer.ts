/**
 * The batched, merging write shared by the server's JSON caches
 * (`public_user_cache` in `user-cache.ts`, `entity_cache` in
 * `entity-cache.ts`): tables of `(id, data, fetched_at)`, optionally under a
 * scope column, where `data` is a JSON object.
 *
 * A write merges over what is stored: a list entry is a subset of the full
 * object, and must not erase fields only the full fetch has.
 *
 * Every SQLite call is synchronous, so a write must not hold the event loop:
 * each chunk of {@link WRITE_CHUNK} items is one read and one write statement
 * (one commit), with a real yield before it. It used to be one read and one
 * committed upsert per item with no yield, about a second per friends-list
 * burst at boot. Writes to one table are queued, so two overlapping writes for
 * one id cannot each merge over a stale copy.
 */
import sqliteService from '../../vrcx-patched/src/services/sqlite.js';
import { log } from './log.ts';

/** Items read, merged and written per statement, with a yield before each. */
export const WRITE_CHUNK = 100;

/**
 * @param options `scopeColumn` is a second key column every write names a value for (`entity_type`); `noun` names an item
 *   in log lines when a write has no scope (`user`; default `row`); `ensureTable` says whether the table is usable
 * @returns `write` persists items that are already validated; `reset` is for tests
 */
export function createJsonCacheWriter({
    table,
    idColumn,
    scopeColumn,
    noun = 'row',
    ensureTable
}: {
    table: string;
    idColumn: string;
    scopeColumn?: string;
    noun?: string;
    ensureTable: () => Promise<boolean>;
}): {
    write: (items: { id: string }[], scope?: string) => Promise<void>;
    reset: () => void;
} {
    const key = scopeColumn ? `${scopeColumn}, ${idColumn}` : idColumn;
    // `@rows` is a JSON array of [id, data]. One statement is one commit.
    // `WHERE true` is what SQLite needs for an upsert fed by a SELECT (without
    // it `ON CONFLICT` parses as a join constraint).
    const upsertBatch = `INSERT INTO ${table} (${key}, data, fetched_at)
SELECT ${scopeColumn ? '@scope, ' : ''}json_extract(value, '$[0]'), json_extract(value, '$[1]'), @now FROM json_each(@rows) WHERE true
ON CONFLICT (${key}) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`;
    const readBatch = `SELECT ${idColumn}, data FROM ${table} WHERE ${scopeColumn ? `${scopeColumn} = @scope AND ` : ''}${idColumn} IN (SELECT value FROM json_each(@ids))`;

    /**
     * @returns The stored objects among them; a row that no longer parses counts as absent
     */
    async function readStored(ids: string[], scope: string | undefined): Promise<Map<string, any>> {
        const found: Map<string, any> = new Map();
        await sqliteService.execute(
            (row) => {
                try {
                    found.set(row[0], JSON.parse(row[1]));
                } catch {
                    // overwritten by this write
                }
            },
            readBatch,
            { '@scope': scope, '@ids': JSON.stringify(ids) }
        );
        return found;
    }

    async function persist(items: { id: string }[], scope: string | undefined) {
        if (items.length === 0 || !(await ensureTable())) {
            return;
        }
        const now = new Date().toISOString();
        for (let start = 0; start < items.length; start += WRITE_CHUNK) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- yields between batches
            await new Promise((resolve) => setImmediate(resolve));
            const chunk = items.slice(start, start + WRITE_CHUNK);
            try {
                // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
                const stored = await readStored(
                    chunk.map((item) => item.id),
                    scope
                );
                const merged: Map<string, any> = new Map();
                for (const item of chunk) {
                    const previous = merged.get(item.id) ?? stored.get(item.id);
                    merged.set(item.id, previous ? { ...previous, ...item } : item);
                }
                // oxlint-disable-next-line eslint/no-await-in-loop -- batches run in turn so the server stays responsive
                await sqliteService.executeNonQuery(upsertBatch, {
                    '@scope': scope,
                    '@rows': JSON.stringify([...merged].map(([id, item]) => [id, JSON.stringify(item)])),
                    '@now': now
                });
            } catch (err) {
                log.warn(
                    `${table}: failed to persist ${chunk.length} ${scope ?? noun}s: ${err instanceof Error ? err.message : String(err)}`
                );
            }
        }
    }

    let queue: Promise<void> = Promise.resolve();

    return {
        write(items, scope) {
            const run = queue.then(() => persist(items, scope));
            queue = run.catch(() => {});
            return run;
        },
        reset() {
            queue = Promise.resolve();
        }
    };
}
