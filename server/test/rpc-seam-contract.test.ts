/**
 * The RPC seam contract: a value a client passes to `database.*` (or gets
 * back) arrives as itself, as it does in upstream's in-process build.
 *
 * Runs both real client transports (`client-web/shims/rpc-client.ts` and
 * `client-desktop/shims/agent-rpc.ts`, the latter with a stand-in for the
 * main-process `vrcx-rpc` handler that does what `src-electron/main.js`
 * does) against a real listening server and real upstream database methods.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { rpcCall as desktopRpcCall } from '../../client-desktop/shims/agent-rpc.ts';
import { rpcCall as webRpcCall } from '../../client-web/shims/rpc-client.ts';
import { migrate, openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { decodeRpcValue, encodeRpcValue } from '../../shared/protocol/codec.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

const TEST_USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

let dir: string;
let handle: any;
let server: import('node:http').Server;
let origin: string;
let token: string;
const realFetch = globalThis.fetch;

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-rpc-contract-'));
    handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true
    });
    await migrate(handle, { userId: TEST_USER_ID });
    await handle.configRepository.init();
    const secret = generateTotpSecret();
    await setServerTotp(handle, secret);
    ({ server } = await createHttpServer(handle));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;

    const login = await realFetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    token = (await login.json()).token;

    // The web client posts same-origin with its session cookie.
    globalThis.fetch = (url, init: any = {}) =>
        realFetch(url === '/api/rpc' ? `${origin}/api/rpc` : url, {
            ...init,
            headers: { ...init.headers, Authorization: `Bearer ${token}` }
        });
    // The desktop client's main process: JSON body, bearer token, parsed reply.
    globalThis.window.vrcxDesktopAgent = {
        rpc: async (target, method, args) => {
            const response = await realFetch(`${origin}/api/rpc`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`
                },
                body: JSON.stringify({ target, method, args })
            });
            return response.json();
        }
    };
});

afterAll(async () => {
    globalThis.fetch = realFetch;
    delete globalThis.window.vrcxDesktopAgent;
    await new Promise((resolve) => server.close(resolve));
    handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('rpc-codec', () => {
    it('round-trips Map, Set and undefined, nested', () => {
        const value = [
            undefined,
            new Map([['a', new Set([1, undefined])]]),
            { list: [undefined, null], skipped: undefined }
        ];
        const decoded = decodeRpcValue(JSON.parse(JSON.stringify(encodeRpcValue(value))));
        expect(decoded).toHaveLength(3);
        expect(decoded[0]).toBeUndefined();
        expect(decoded[1]).toBeInstanceOf(Map);
        expect([...decoded[1].get('a')]).toEqual([1, undefined]);
        expect(decoded[2].list).toEqual([undefined, null]);
        expect('skipped' in decoded[2]).toBe(false);
    });

    it('leaves untagged data alone', () => {
        const value = { __rpcType: 'undefined', other: 1 };
        expect(decodeRpcValue(value)).toEqual(value);
        expect(decodeRpcValue([null, 'x', 3])).toEqual([null, 'x', 3]);
    });
});

describe.each([
    ['web client', webRpcCall],
    ['desktop client', desktopRpcCall]
])('RPC seam contract: %s', (_name, rpcCall) => {
    it('arguments and results survive the round trip', async () => {
        handle.database.__testEcho = async (...args) => args;
        try {
            const sent = [
                new Map([['usr_a', ['usr_b']]]),
                new Set(['x', 'y']),
                undefined,
                null,
                { nested: new Map([['k', 1]]) },
                'tail'
            ];
            const received = await rpcCall('db', '__testEcho', sent);
            expect(received).toHaveLength(sent.length);
            expect(received[0]).toBeInstanceOf(Map);
            expect([...received[0]]).toEqual([['usr_a', ['usr_b']]]);
            expect(received[1]).toBeInstanceOf(Set);
            expect([...received[1]]).toEqual(['x', 'y']);
            expect(received[2]).toBeUndefined();
            expect(received[3]).toBeNull();
            expect(received[4].nested).toBeInstanceOf(Map);
            expect(received[5]).toBe('tail');
        } finally {
            delete handle.database.__testEcho;
        }
    });

    // FORK-1: upstream calls lookupFeedDatabase(filter, vipList, undefined,
    // excludedUserIds). As null, the default no longer applies.
    it('an undefined argument still takes the parameter default', async () => {
        handle.database.__testDefaulted = async (a, limit = 50, c = 'c') => ({
            a,
            limit,
            c
        });
        try {
            expect(await rpcCall('db', '__testDefaulted', ['a', undefined, 'z'])).toEqual({
                a: 'a',
                limit: 50,
                c: 'z'
            });
        } finally {
            delete handle.database.__testDefaulted;
        }
    });

    // DB-3: a Map argument arrived as {}, so the snapshot saved as empty and
    // the stored graph was deleted.
    it('saves the mutual-friend graph and its meta from Map arguments', async () => {
        await rpcCall('db', 'bulkUpsertMutualGraphMeta', [
            new Map([
                ['usr_a', { optedOut: false }],
                ['usr_c', { optedOut: true }]
            ])
        ]);
        await rpcCall('db', 'saveMutualGraphSnapshot', [
            new Map([
                ['usr_a', ['usr_x', 'usr_y']],
                ['usr_b', ['usr_x']]
            ])
        ]);

        const snapshot = await rpcCall('db', 'getMutualGraphSnapshot', []);
        expect(snapshot).toBeInstanceOf(Map);
        expect(snapshot.get('usr_a')?.toSorted()).toEqual(['usr_x', 'usr_y']);
        expect(snapshot.get('usr_b')).toEqual(['usr_x']);
        const meta = await rpcCall('db', 'getMutualGraphMeta', []);
        expect(meta.size).toBe(2);
    });

    // DB-4: 10,000 sessions (about 1 MiB) were dropped, while the cursor
    // write after them was stored.
    it('stores a large Activity session rebuild', async () => {
        const sessions = Array.from({ length: 25_000 }, (_, i) => {
            const start = Date.UTC(2020, 0, 1) + i * 3_600_000;
            return {
                start,
                end: start + 1_800_000,
                isOpenTail: false,
                sourceRevision: `rev-${i}`
            };
        });
        expect(JSON.stringify(sessions).length).toBeGreaterThan(2 * 1024 * 1024);

        await rpcCall('db', 'replaceActivitySessionsV2', ['usr_big', sessions]);
        const stored = await rpcCall('db', 'getActivitySessionsV2', ['usr_big']);
        expect(stored).toHaveLength(sessions.length);
    }, 60_000);
});

describe('request body limits', () => {
    it('answers an oversize body on an unauthenticated route with 413', async () => {
        const response = await realFetch(`${origin}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: 'x'.repeat(1024 * 1024 + 10) })
        });
        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({
            ok: false,
            error: 'Request body too large'
        });
    });

    it('does not read a signed-out RPC body at all', async () => {
        const response = await realFetch(`${origin}/api/rpc`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ target: 'db', method: 'x', args: ['x'.repeat(2 * 1024 * 1024)] })
        });
        expect(response.status).toBe(401);
    });
});
