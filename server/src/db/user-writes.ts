/**
 * Which `database` facade methods a client's write runs in one transaction of
 * its own, so its statements are stored together or not at all: the `user`
 * entries of the database manifest (`shared/protocol/db-manifest.ts`), less
 * the ones below.
 *
 * The RPC dispatcher runs each of these in one transaction
 * (`Gateway.runInTransaction`) when the writer worker owns the connection.
 */
import { dbManifestEntry } from '../../../shared/protocol/db-manifest.ts';
import { FEED_DEDUP_METHODS } from '../feed-dedup.ts';

/**
 * Never run in a transaction of their own: SQLite refuses `VACUUM` inside one,
 * and `feed-dedup` hands one caller's in-flight write to another caller, who
 * would be told of a row a rolled-back transaction never stored.
 */
export const NEVER_WRAPPED: ReadonlySet<string> = new Set(['vacuum', 'optimize', ...FEED_DEDUP_METHODS]);

/** Whether a client's call of `method` is a write to run in one transaction of its own. */
export function isWrappedUserWrite(method: string): boolean {
    return dbManifestEntry(method)?.class === 'user' && !NEVER_WRAPPED.has(method);
}

/** Whether `method` only reads, so a client's call of it needs no request record. */
export function isDbRead(method: string): boolean {
    return dbManifestEntry(method)?.class === 'read';
}
