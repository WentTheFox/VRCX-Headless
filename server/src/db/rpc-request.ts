/**
 * `rpc_request`: the record of each client request that changes something, so
 * a repeat of the same request id gets the first run's reply instead of
 * running again. Fork-owned, created here as the `cookies` table is.
 *
 * A row is `pending` while a write outside one transaction, or a request to
 * VRChat, runs; `done` with its reply once it has; `refused` for an id the
 * server has said it never saw, so a copy arriving late cannot run. Rows are
 * pruned after {@link RECORD_LIFETIME_MS}.
 */
import type { SQLiteContract } from './database.ts';

/** How long a row is kept. */
export const RECORD_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * How long a missing row still proves nothing ran: the lifetime less an hour,
 * so a server clock moved forward cannot have pruned a row early.
 */
export const RECORD_TRUSTED_FOR_MS = RECORD_LIFETIME_MS - 60 * 60 * 1000;

/** Why a reply body was not stored: over the size limit, or never to be stored. */
export type NoBody = 'large' | 'doNotStore';

export type RpcRequestState = 'pending' | 'done' | 'refused';

/** What is stored of a finished request's reply. */
export type StoredReply = {
    /** The HTTP status: VRChat's for a proxied request, else the server's own */
    status: number;
    ok: boolean;
    /** The reply as sent, as JSON; null when `noBody` says why */
    reply: string | null;
    noBody: NoBody | null;
};

export type RpcRequestRow = {
    id: string;
    digest: string | null;
    state: RpcRequestState;
    status: number | null;
    ok: boolean | null;
    reply: string | null;
    noBody: NoBody | null;
    createdAt: number;
};

const CREATE_TABLE =
    'CREATE TABLE IF NOT EXISTS `rpc_request` (`id` TEXT PRIMARY KEY, `digest` TEXT, `state` TEXT, ' +
    '`status` INTEGER, `ok` INTEGER, `reply` TEXT, `no_body` TEXT, `created_at` INTEGER)';

export async function createRpcRequestTable(sql: SQLiteContract): Promise<void> {
    await sql.ExecuteNonQuery(CREATE_TABLE);
}

function replyParams(reply: StoredReply) {
    return {
        '@status': reply.status,
        '@ok': reply.ok ? 1 : 0,
        '@reply': reply.reply,
        '@noBody': reply.noBody
    };
}

const INSERT_DONE =
    'INTO rpc_request (id, digest, state, status, ok, reply, no_body, created_at) ' +
    "VALUES (@id, @digest, 'done', @status, @ok, @reply, @noBody, @now)";

/**
 * Records a finished request inside the transaction of the write it records,
 * so the two are stored together or not at all. An id that already has a row
 * (refused, say, by a status question that got there first) fails the insert,
 * and with it the transaction: the write is not stored under an id the client
 * was told was not saved.
 */
export async function recordInTransaction(
    sql: SQLiteContract,
    id: string,
    digest: string,
    reply: StoredReply,
    now: number = Date.now()
): Promise<void> {
    await sql.ExecuteNonQuery(`INSERT ${INSERT_DONE}`, {
        '@id': id,
        '@digest': digest,
        '@now': now,
        ...replyParams(reply)
    });
}

/**
 * Records a request whose transaction rolled back, or that never reached one.
 * An id already recorded keeps its row.
 */
export async function recordFailed(
    sql: SQLiteContract,
    id: string,
    digest: string,
    reply: StoredReply,
    now: number = Date.now()
): Promise<void> {
    await sql.ExecuteNonQuery(`INSERT OR IGNORE ${INSERT_DONE}`, {
        '@id': id,
        '@digest': digest,
        '@now': now,
        ...replyParams(reply)
    });
}

/** Records a request about to run that cannot share a transaction with its record. */
export async function recordPending(
    sql: SQLiteContract,
    id: string,
    digest: string,
    now: number = Date.now()
): Promise<void> {
    await sql.ExecuteNonQuery(
        "INSERT INTO rpc_request (id, digest, state, created_at) VALUES (@id, @digest, 'pending', @now)",
        { '@id': id, '@digest': digest, '@now': now }
    );
}

/** Marks a `pending` request done, with its reply; returns how many rows changed (0 or 1). */
export async function recordDone(sql: SQLiteContract, id: string, reply: StoredReply): Promise<number> {
    return Number(
        await sql.ExecuteNonQuery(
            "UPDATE rpc_request SET state = 'done', status = @status, ok = @ok, reply = @reply, no_body = @noBody " +
                "WHERE id = @id AND state = 'pending'",
            { '@id': id, ...replyParams(reply) }
        )
    );
}

/** Records an id the server has said it never saw, unless it has a row already. */
export async function recordRefused(sql: SQLiteContract, id: string, now: number = Date.now()): Promise<void> {
    await sql.ExecuteNonQuery(
        "INSERT OR IGNORE INTO rpc_request (id, state, created_at) VALUES (@id, 'refused', @now)",
        { '@id': id, '@now': now }
    );
}

export async function lookup(sql: SQLiteContract, id: string): Promise<RpcRequestRow | null> {
    const rows = await sql.Execute(
        'SELECT id, digest, state, status, ok, reply, no_body, created_at FROM rpc_request WHERE id = @id',
        { '@id': id }
    );
    const row = rows[0];
    if (row === undefined) {
        return null;
    }
    const [rowId, digest, state, status, ok, reply, noBody, createdAt] = row;
    return {
        id: rowId,
        digest: digest ?? null,
        state,
        status: status === null || status === undefined ? null : Number(status),
        ok: ok === null || ok === undefined ? null : Number(ok) !== 0,
        reply: reply ?? null,
        noBody: noBody ?? null,
        createdAt: Number(createdAt)
    };
}

/** Deletes rows older than the lifetime; returns how many. */
export async function prune(sql: SQLiteContract, now: number = Date.now()): Promise<number> {
    return Number(
        await sql.ExecuteNonQuery('DELETE FROM rpc_request WHERE created_at <= @cutoff', {
            '@cutoff': now - RECORD_LIFETIME_MS
        })
    );
}
