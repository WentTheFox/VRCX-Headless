/**
 * Request ids on `/api/rpc`: a repeat of a request is answered from the
 * record instead of running twice, and `request.status` tells a client that
 * lost a reply what became of it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeRpcValue } from '../../shared/protocol/codec.ts';
import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import type { Gateway } from '../src/db/gateway.ts';
import {
    lookup,
    prune,
    RECORD_LIFETIME_MS,
    RECORD_TRUSTED_FOR_MS,
    recordPending,
    recordRefused
} from '../src/db/rpc-request.ts';
import { createHttpServer } from '../src/http-server.ts';
import {
    LARGE_REPLIES_MAX_BYTES,
    LARGE_REPLY_BYTES,
    LARGE_REPLY_KEPT_MS,
    recordKind,
    RpcReliability
} from '../src/http/rpc-reliability.ts';
import { log } from '../src/log.ts';
import { isDoNotStore } from '../src/rpc-access.ts';
import { dispatchRpc } from '../src/rpc.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const HOUR = 60 * 60 * 1000;

let dir: string;
let handle: DatabaseHandle;
let gateway: Gateway;
let clock: number;
let reliability: RpcReliability;
const replaced: [string, Function][] = [];

const options = { getCurrentUser: () => ({ id: USER_ID }), apiEnabled: true };

let idCounter = 0;
/** A fresh v4 UUID per call, readable in a failure. */
function newId(): string {
    idCounter += 1;
    return `00000000-0000-4000-8000-${String(idCounter).padStart(12, '0')}`;
}

const db = (method: string, args: unknown[] = []) => ({ target: 'db', method, args: encodeRpcValue(args) });
const memo = (text: string) =>
    db('setUserMemo', [{ userId: USER_ID, editedAt: '2026-12-09T00:00:00.000Z', memo: text }]);

function send(instance: RpcReliability, request: object, id: string | undefined) {
    return instance.handle(request, id, options);
}

const status = (instance: RpcReliability, id: unknown, heldFor?: unknown) =>
    send(
        instance,
        { target: 'request', method: 'status', args: heldFor === undefined ? [id] : [id, heldFor] },
        newId()
    );

/** Stands in for a facade method until the test ends. */
function replaceMethod(name: string, fn: Function) {
    replaced.push([name, handle.database[name]]);
    handle.database[name] = fn;
}

/** A facade method that waits until released, counting its calls. */
function blockedMethod(name: string, result: unknown = null) {
    let release: () => void;
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    const calls = { count: 0 };
    replaceMethod(name, async () => {
        calls.count += 1;
        await released;
        return result;
    });
    return { calls, release: () => release() };
}

const memoRows = async () =>
    (await gateway.Execute('SELECT user_id, memo FROM memos ORDER BY user_id')).map((row) => `${row[0]}=${row[1]}`);

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-rpc-reliability-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true, connection: 'worker' });
    gateway = handle.sql as Gateway;
    await migrate(handle, { userId: USER_ID });
});

beforeEach(async () => {
    clock = 1_000_000;
    reliability = new RpcReliability(handle, { now: () => clock });
    await reliability.start();
});

afterEach(async () => {
    reliability.stop();
    for (const [name, original] of replaced.splice(0).toReversed()) {
        handle.database[name] = original;
    }
    vi.restoreAllMocks();
    await gateway.exec('DELETE FROM rpc_request');
    await gateway.exec('DELETE FROM memos');
});

afterAll(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('the X-Vrcx-Request header', () => {
    it('refuses an id that is not a UUID with 400, running nothing', async () => {
        const spy = vi.spyOn(handle.database as Record<string, any>, 'setUserMemo');
        const reply = await send(reliability, memo('a'), 'not-a-uuid');
        expect(reply).toMatchObject({ httpStatus: 400, body: { ok: false }, ran: false });
        expect(spy).not.toHaveBeenCalled();
    });

    it('runs a request with no id unrecorded', async () => {
        const reply = await send(reliability, memo('a'), undefined);
        expect(reply).toEqual({ httpStatus: 200, body: { ok: true, result: null }, ran: true });
        expect(await gateway.Execute('SELECT COUNT(*) FROM rpc_request')).toEqual([[0]]);
    });

    it('counts every request in flight, with an id or without', async () => {
        const blocked = blockedMethod('setUserMemo');
        const id = newId();
        const pending = [
            send(reliability, memo('a'), undefined),
            send(reliability, memo('b'), id),
            send(reliability, memo('b'), id)
        ];
        await vi.waitFor(() => expect(blocked.calls.count).toBeGreaterThan(0));
        // The repeat waits on its first run and is counted all the same.
        expect(reliability.inFlight).toBe(3);
        blocked.release();
        await Promise.all(pending);
        expect(reliability.inFlight).toBe(0);
    });
});

describe('a wrapped user write', () => {
    it('is recorded in its own transaction and answered from the record when repeated', async () => {
        const id = newId();
        const first = await send(reliability, memo('a'), id);
        expect(first).toEqual({ httpStatus: 200, body: { ok: true, result: null }, ran: true });
        expect(await lookup(gateway, id)).toMatchObject({ state: 'done', ok: true, status: 200 });

        const spy = vi.spyOn(handle.database as Record<string, any>, 'setUserMemo');
        const repeat = await send(reliability, memo('a'), id);
        expect(repeat).toEqual({ httpStatus: 200, body: { ok: true, result: null }, ran: false });
        expect(spy).not.toHaveBeenCalled();
        expect(await memoRows()).toEqual([`${USER_ID}=a`]);
    });

    it('also answers a repeat that arrives after a restart from the record', async () => {
        const id = newId();
        await send(reliability, memo('a'), id);
        const restarted = new RpcReliability(handle, { now: () => clock });
        const spy = vi.spyOn(handle.database as Record<string, any>, 'setUserMemo');
        expect((await send(restarted, memo('a'), id)).body).toEqual({ ok: true, result: null });
        expect(spy).not.toHaveBeenCalled();
    });

    it('stores neither the write nor the record when the record cannot be written', async () => {
        const reply = await dispatchRpc(handle, memo('a'), {
            ...options,
            recordInTransaction: async () => {
                await globalThis.SQLite.ExecuteNonQuery('INSERT INTO no_such_table (v) VALUES (1)');
            }
        });
        expect(reply).toEqual({ ok: false, error: 'no such table: no_such_table' });
        expect(gateway.inTransaction).toBe(false);
        expect(await memoRows()).toEqual([]);
    });

    it('records a failed write as done and not ok, and answers its repeat with the error', async () => {
        replaceMethod('setUserMemo', async () => {
            await globalThis.SQLite.ExecuteNonQuery('INSERT INTO no_such_table (v) VALUES (1)');
        });
        const id = newId();
        const first = await send(reliability, memo('a'), id);
        expect(first.body).toEqual({ ok: false, error: 'no such table: no_such_table' });
        expect((await send(reliability, memo('a'), id)).body).toEqual(first.body);
        expect((await status(reliability, id, 0)).body).toEqual({
            ok: true,
            result: { state: 'done', ok: false, status: 200, error: 'no such table: no_such_table' }
        });
    });
});

describe('one id names one call', () => {
    it('refuses a repeat whose arguments differ with idMismatch, running nothing', async () => {
        const id = newId();
        await send(reliability, memo('a'), id);
        const reply = await send(reliability, memo('b'), id);
        expect(reply.body).toMatchObject({ ok: false, code: 'idMismatch' });
        expect(await memoRows()).toEqual([`${USER_ID}=a`]);
    });

    it('refuses a repeat with another method while the first still runs', async () => {
        const blocked = blockedMethod('addFriendLogHistory');
        const id = newId();
        const first = send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        await vi.waitFor(() => expect(blocked.calls.count).toBe(1));
        const other = await send(reliability, memo('a'), id);
        expect(other.body).toMatchObject({ ok: false, code: 'idMismatch' });
        blocked.release();
        await first;
    });
});

describe('a write outside one transaction', () => {
    it('is pending while it runs and done after', async () => {
        const blocked = blockedMethod('addFriendLogHistory');
        const id = newId();
        const first = send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        await vi.waitFor(() => expect(blocked.calls.count).toBe(1));
        expect(await lookup(gateway, id)).toMatchObject({ state: 'pending' });
        blocked.release();
        expect((await first).body).toEqual({ ok: true, result: null });
        expect(await lookup(gateway, id)).toMatchObject({ state: 'done', ok: true });
    });

    it('answers unknownOutcome to a repeat that finds it pending with its run gone', async () => {
        const blocked = blockedMethod('addFriendLogHistory');
        const id = newId();
        void send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        await vi.waitFor(() => expect(blocked.calls.count).toBe(1));
        // The server is killed: the next start has no run in memory.
        const restarted = new RpcReliability(handle, { now: () => clock });
        const repeat = await send(restarted, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        expect(repeat.body).toMatchObject({ ok: false, code: 'unknownOutcome' });
        expect(blocked.calls.count).toBe(1);
        expect((await status(restarted, id, 0)).body.result).toEqual({ state: 'interrupted' });
        blocked.release();
    });
});

describe('the temporary auto-accept list', () => {
    /** A list held by the dispatcher, as the server's own is. */
    function withList() {
        const list = { enabled: false, userIds: [] as string[] };
        const runs: string[] = [];
        const dispatch = (async (_handle, request) => {
            const { method, args } = request as { method: string; args: unknown[] };
            runs.push(method);
            if (method === 'setEnabled') {
                list.enabled = args[0] as boolean;
            } else if (method === 'setUserIds') {
                list.userIds = args[0] as string[];
            }
            return { ok: true, result: { ...list } };
        }) as typeof dispatchRpc;
        const instance = new RpcReliability(handle, { dispatch, now: () => clock });
        return { list, runs, instance };
    }
    const call = (method: string, args: unknown[]) => ({ target: 'tempAutoAccept', method, args });

    it('answers a repeated switch from its record, so it cannot undo a newer one', async () => {
        const { list, runs, instance } = withList();
        const on = newId();
        expect((await send(instance, call('setEnabled', [true]), on)).body.result).toMatchObject({ enabled: true });
        // Another device turns it off; then the first device, which lost its reply, sends its request again.
        await send(instance, call('setEnabled', [false]), newId());
        expect((await send(instance, call('setEnabled', [true]), on)).body.result).toMatchObject({ enabled: true });
        expect(list.enabled).toBe(false);
        expect(runs).toEqual(['setEnabled', 'setEnabled']);
    });

    it('answers a repeated list from its record, and does not record a read', async () => {
        const { list, runs, instance } = withList();
        const first = newId();
        await send(instance, call('setUserIds', [['usr_a']]), first);
        await send(instance, call('setUserIds', [['usr_b']]), newId());
        await send(instance, call('setUserIds', [['usr_a']]), first);
        expect(list.userIds).toEqual(['usr_b']);
        const read = newId();
        await send(instance, call('get', []), read);
        expect(await lookup(gateway, read)).toBeNull();
        expect(runs).toEqual(['setUserIds', 'setUserIds', 'get']);
    });
});

describe('a repeat while the first run is going', () => {
    it('waits for that run and gets its reply, for a write', async () => {
        const blocked = blockedMethod('addFriendLogHistory', 'first');
        const id = newId();
        const first = send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        await vi.waitFor(() => expect(blocked.calls.count).toBe(1));
        const repeat = send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        expect((await status(reliability, id, 0)).body.result).toEqual({ state: 'running' });
        blocked.release();
        expect((await first).body).toEqual({ ok: true, result: 'first' });
        expect(await repeat).toEqual({ httpStatus: 200, body: { ok: true, result: 'first' }, ran: false });
        expect(blocked.calls.count).toBe(1);
    });

    it('waits for that run, for a read too', async () => {
        const blocked = blockedMethod('getUserMemo', 'memo');
        const id = newId();
        const first = send(reliability, db('getUserMemo', [USER_ID]), id);
        const repeat = send(reliability, db('getUserMemo', [USER_ID]), id);
        await vi.waitFor(() => expect(blocked.calls.count).toBe(1));
        blocked.release();
        expect((await first).body).toEqual({ ok: true, result: 'memo' });
        expect((await repeat).body).toEqual({ ok: true, result: 'memo' });
        expect(blocked.calls.count).toBe(1);
    });
});

describe('what is not recorded', () => {
    it('does not record a read', async () => {
        const id = newId();
        expect((await send(reliability, db('getUserMemo', [USER_ID]), id)).body.ok).toBe(true);
        expect(await lookup(gateway, id)).toBeNull();
        // Run again: a read changes nothing, so a repeat just runs.
        const spy = vi.spyOn(handle.database as Record<string, any>, 'getUserMemo');
        await send(reliability, db('getUserMemo', [USER_ID]), id);
        expect(spy).toHaveBeenCalledOnce();
    });

    it('classes reads, VRChat GETs, wrapped writes and other writes', () => {
        const execute = (method?: string) => ({ target: 'webapi', method: 'Execute', args: [{ url: 'x', method }] });
        expect(recordKind(handle, db('getUserMemo'))).toBe('none');
        expect(recordKind(handle, { target: 'config', method: 'getString', args: ['k'] })).toBe('none');
        expect(recordKind(handle, { target: 'config', method: 'snapshot', args: [] })).toBe('none');
        expect(recordKind(handle, execute('GET'))).toBe('none');
        expect(recordKind(handle, execute(undefined))).toBe('none');
        expect(recordKind(handle, execute('put'))).toBe('twoStep');
        expect(recordKind(handle, db('setUserMemo'))).toBe('transaction');
        expect(recordKind(handle, db('addFriendLogHistory'))).toBe('twoStep');
        expect(recordKind(handle, db('vacuum'))).toBe('twoStep');
        // A config write shares its transaction with its version and its record.
        expect(recordKind(handle, { target: 'config', method: 'setString', args: ['k', 'v'] })).toBe('transaction');
        expect(recordKind(handle, { target: 'apikeys', method: 'create', args: [] })).toBe('twoStep');
        expect(recordKind(handle, { target: 'request', method: 'status', args: [] })).toBe('none');
    });
});

describe('replies not stored in full', () => {
    it('keeps a reply over 64 KiB in memory for 60 s, then answers bodyUnavailable', async () => {
        const big = 'x'.repeat(LARGE_REPLY_BYTES + 1);
        replaceMethod('setUserMemo', async () => big);
        const id = newId();
        expect((await send(reliability, memo('a'), id)).body).toEqual({
            ok: true,
            result: big
        });
        expect(await lookup(gateway, id)).toMatchObject({ state: 'done', ok: true, reply: null, noBody: 'large' });

        clock += LARGE_REPLY_KEPT_MS - 1;
        expect((await send(reliability, memo('a'), id)).body).toEqual({
            ok: true,
            result: big
        });
        clock += 1;
        expect((await send(reliability, memo('a'), id)).body).toEqual({
            ok: false,
            code: 'bodyUnavailable',
            status: 200,
            error: expect.any(String)
        });
    });

    it('drops expired large replies on a short timer, not only at the hourly prune', async () => {
        const swept = new RpcReliability(handle, { now: () => clock, largeSweepMs: 10 });
        await swept.start();
        try {
            replaceMethod('setUserMemo', async () => 'x'.repeat(LARGE_REPLY_BYTES + 1));
            await send(swept, memo('a'), newId());
            expect(swept.largeReplyBytes).toBeGreaterThan(LARGE_REPLY_BYTES);
            clock += LARGE_REPLY_KEPT_MS;
            await vi.waitFor(() => expect(swept.largeReplyBytes).toBe(0));
        } finally {
            swept.stop();
        }
    });

    it('caps the memory large replies use, dropping the oldest first', async () => {
        const size = LARGE_REPLY_BYTES + 1;
        const capped = new RpcReliability(handle, { now: () => clock, largeMaxBytes: 2 * size + 100 });
        expect(LARGE_REPLIES_MAX_BYTES).toBe(32 * 1024 * 1024);
        replaceMethod('setUserMemo', async () => 'x'.repeat(LARGE_REPLY_BYTES + 1));
        const ids = [newId(), newId(), newId()];
        for (const id of ids) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- one reply after another, oldest first
            await send(capped, memo('a'), id);
        }
        expect(capped.largeReplyBytes).toBeLessThanOrEqual(2 * size + 100);
        expect((await send(capped, memo('a'), ids[0])).body).toMatchObject({ code: 'bodyUnavailable' });
        expect((await send(capped, memo('a'), ids[2])).body).toMatchObject({ ok: true });
    });

    it('records a do-not-store reply as done with no body, and answers its repeat doneNoBody', async () => {
        const id = newId();
        const create = { target: 'apikeys', method: 'create', args: [{ name: 'test', scopes: ['profile:read'] }] };
        const first = await send(reliability, create, id);
        expect(first.body.ok).toBe(true);
        expect(first.body.result.key).toEqual(expect.any(String));
        expect(await lookup(gateway, id)).toMatchObject({ state: 'done', reply: null, noBody: 'doNotStore' });
        expect((await send(reliability, create, id)).body).toEqual({
            ok: false,
            code: 'doneNoBody',
            status: 200,
            error: expect.any(String)
        });
    });
});

describe('the do-not-store list', () => {
    const OWN = 'http://127.0.0.1:4000/proxy/api/1';
    const stored = (url: string) => !isDoNotStore('webapi', 'Execute', [{ url, method: 'POST' }], OWN);

    it('covers a new API key, nothing else of apikeys', () => {
        expect(isDoNotStore('apikeys', 'create', [], OWN)).toBe(true);
        expect(isDoNotStore('config', 'snapshot', [], OWN)).toBe(true);
        expect(isDoNotStore('apikeys', 'revoke', [], OWN)).toBe(false);
    });

    it("covers VRChat's sign-in routes, however the path is spelt", () => {
        expect(stored('https://api.vrchat.cloud/api/1/auth/twofactorauth/totp/verify')).toBe(false);
        expect(stored('https://api.vrchat.cloud/api/1/auth')).toBe(false);
        expect(stored('https://api.vrchat.cloud//api/1//auth/user')).toBe(false);
        expect(stored('https://api.vrchat.cloud/API/1/Auth/user')).toBe(false);
        expect(stored('https://api.vrchat.cloud/api/1/users/../auth/user')).toBe(false);
        expect(stored('https://api.vrchat.cloud/api/1/authors')).toBe(true);
        expect(stored('https://api.vrchat.cloud/api/1/users/usr_x')).toBe(true);
        expect(stored('not a url')).toBe(true);
    });

    it('covers the sign-in routes under the configured endpoint, on its origin only', () => {
        expect(stored(`${OWN}/auth/user`)).toBe(false);
        expect(stored('http://127.0.0.1:4000/proxy/api/1//auth')).toBe(false);
        expect(stored(`${OWN}/authors`)).toBe(true);
        expect(stored('http://127.0.0.1:5000/proxy/api/1/auth')).toBe(true);
    });
});

describe('when the record and the run could disagree', () => {
    it('keeps the committed reply when a statement the write left running fails after its COMMIT', async () => {
        const warn = vi.spyOn(log, 'warn');
        replaceMethod('setUserMemo', async () => {
            await globalThis.SQLite.ExecuteNonQuery(
                "INSERT INTO memos (user_id, edited_at, memo) VALUES ('usr_late', 'e', 'kept')"
            );
        });
        // Once the request's record is in the transaction, the call (its scope) issues one more statement on the
        // next turn: by then the gateway has posted the COMMIT, so the statement runs after it.
        const execute = gateway.ExecuteNonQuery.bind(gateway);
        vi.spyOn(gateway, 'ExecuteNonQuery').mockImplementation(async (sql, args) => {
            const result = await execute(sql, args);
            if (sql.startsWith('INSERT INTO rpc_request')) {
                setImmediate(() => void execute('INSERT INTO no_such_table (v) VALUES (1)', null).catch(() => {}));
            }
            return result;
        });
        const id = newId();
        const reply = await send(reliability, memo('a'), id);
        expect(warn).toHaveBeenCalledWith('A statement a stored write left running failed after it committed', {
            message: 'no such table: no_such_table'
        });
        expect(reply.body).toEqual({ ok: true, result: null });
        expect(await lookup(gateway, id)).toMatchObject({ state: 'done', ok: true });
        expect(await memoRows()).toEqual(['usr_late=kept']);
    });

    it('warns and leaves the row pending when the finished request cannot be recorded', async () => {
        const warn = vi.spyOn(log, 'warn');
        // A reply JSON cannot store.
        replaceMethod('addFriendLogHistory', async () => 1n);
        const id = newId();
        const reply = await send(reliability, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id);
        expect(reply.body).toEqual({ ok: true, result: 1n });
        expect(warn).toHaveBeenCalledWith('Could not record a finished request', { message: expect.any(String) });
        expect(await lookup(gateway, id)).toMatchObject({ state: 'pending' });
        // Never run twice: a repeat after a restart is told the outcome is unknown.
        const restarted = new RpcReliability(handle, { now: () => clock });
        expect((await send(restarted, db('addFriendLogHistory', [{ type: 'FriendRequest' }]), id)).body).toMatchObject({
            code: 'unknownOutcome'
        });
    });
});

describe('request.status', () => {
    it('answers done with ok and status for a committed write', async () => {
        const id = newId();
        await send(reliability, memo('a'), id);
        expect((await status(reliability, id, 1000)).body).toEqual({
            ok: true,
            result: { state: 'done', ok: true, status: 200 }
        });
    });

    it('answers none for an unknown id, and then refuses that id if it arrives late', async () => {
        const id = newId();
        expect((await status(reliability, id, 5000)).body.result).toEqual({ state: 'none' });
        const late = await send(reliability, memo('a'), id);
        expect(late.body).toMatchObject({ ok: false, code: 'idMismatch' });
        expect(await memoRows()).toEqual([]);
    });

    it('answers none just under 23 hours, and expired from exactly 23 hours', async () => {
        expect((await status(reliability, newId(), RECORD_TRUSTED_FOR_MS - 1)).body.result).toEqual({
            state: 'none'
        });
        const id = newId();
        expect((await status(reliability, id, RECORD_TRUSTED_FOR_MS)).body.result).toEqual({ state: 'expired' });
        // Refused as `none` is.
        expect((await send(reliability, memo('a'), id)).body).toMatchObject({
            code: 'idMismatch'
        });
    });

    it('answers expired, not none, for a write that committed and whose row was pruned', async () => {
        const id = newId();
        await send(reliability, memo('a'), id);
        clock += RECORD_LIFETIME_MS + HOUR;
        await prune(gateway, clock);
        expect(await lookup(gateway, id)).toBeNull();
        expect((await status(reliability, id, 25 * HOUR)).body.result).toEqual({ state: 'expired' });
    });

    it('never refuses an id and stores its write too, when the write arrives during the lookup', async () => {
        const id = newId();
        const asked = reliability.status(id, 1000);
        const written = send(reliability, memo('a'), id);
        expect(await asked).toEqual({ state: 'none' });
        expect((await written).body).toMatchObject({ ok: false, code: 'idMismatch' });
        expect(await memoRows()).toEqual([]);
        expect(await lookup(gateway, id)).toMatchObject({ state: 'refused' });
    });

    it('rolls back a wrapped write whose id was refused after its lookup, and refuses it', async () => {
        const id = newId();
        const racing = new RpcReliability(handle, {
            now: () => clock,
            dispatch: async (...args) => {
                // A status question's refusal, committed between the write's lookup and its transaction.
                await recordRefused(gateway, id, clock);
                return dispatchRpc(...args);
            }
        });
        const reply = await send(racing, memo('a'), id);
        expect(reply.body).toMatchObject({ ok: false, code: 'idMismatch' });
        expect(await memoRows()).toEqual([]);
        expect(await lookup(gateway, id)).toMatchObject({ state: 'refused' });
    });

    it('answers interrupted for a pending row with no run', async () => {
        const id = newId();
        await recordPending(gateway, id, 'digest', clock);
        expect((await status(reliability, id, 0)).body.result).toEqual({ state: 'interrupted' });
    });

    it.each([
        ['negative', -1],
        ['missing', undefined],
        ['not a number', '5'],
        ['fractional', 1.5]
    ])('refuses a %s heldFor with 400', async (_name, heldFor) => {
        const reply = await status(reliability, newId(), heldFor);
        expect(reply.httpStatus).toBe(400);
        expect(reply.body.ok).toBe(false);
    });

    it('refuses an id that is not a UUID with 400', async () => {
        expect((await status(reliability, 'nope', 0)).httpStatus).toBe(400);
    });
});

describe('/api/rpc while the server is not serving', () => {
    let servers: import('node:http').Server[] = [];

    afterEach(async () => {
        delete process.env.VRCX_SERVER_TOTP_SECRET;
        for (const server of servers) {
            await new Promise((resolve) => server.close(resolve));
        }
        servers = [];
    });

    async function listen(server: import('node:http').Server) {
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        return `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    }

    it('answers notStarted at once while the database is not ready', async () => {
        process.env.VRCX_SERVER_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
        const { server } = await createHttpServer({ databasePath: 'unused', configRepository: null } as any, {
            ready: new Promise(() => {})
        });
        const origin = await listen(server);
        const reply = await fetch(`${origin}/api/rpc`, { method: 'POST', body: '{}' });
        expect(reply.status).toBe(503);
        expect(await reply.json()).toMatchObject({ ok: false, code: 'notStarted' });
    });

    it('answers notStarted once shutdown has begun', async () => {
        const { server, beginShutdown } = await createHttpServer(handle);
        const origin = await listen(server);
        beginShutdown();
        const reply = await fetch(`${origin}/api/rpc`, { method: 'POST', body: '{}' });
        expect(reply.status).toBe(503);
        expect(await reply.json()).toMatchObject({ ok: false, code: 'notStarted' });
    });
});
