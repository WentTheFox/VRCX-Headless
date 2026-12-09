/**
 * Every kind of call the fork's clients make over `/api/rpc` still succeeds
 * under the access rules, against a real database: a `db` read and write,
 * every `config` method, `lastUserLoggedIn`, `webapi.Execute`, the update
 * check, both caches and the API key methods.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { getUpdateInfo } = vi.hoisted(() => ({ getUpdateInfo: vi.fn(async () => ({ available: false })) }));
vi.mock('../src/update-release.ts', () => ({
    getUpdateInfo,
    REPO_CONFIG_KEY: 'VRCX_forkUpdateRepo',
    isClientUpdateRepoAllowed: () => false
}));
vi.mock('../src/web-bundle.ts', () => ({ checkForWebBundleUpdate: vi.fn(async () => {}) }));

import { CookieStore } from '../src/cookies.ts';
import { migrate, openDatabase } from '../src/db/database.ts';
import { dispatchRpc } from '../src/rpc.ts';
import { WebApiShim } from '../src/shims/webapi.ts';

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';

describe('legitimate client calls', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-legitimate-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await migrate(handle, { userId: USER_ID });
        await handle.database.initUserTables(USER_ID);
        globalThis.WebApi = {
            async Execute(options) {
                return { Item1: 200, Item2: JSON.stringify({ echoed: options.url }) };
            }
        };
    });

    afterAll(async () => {
        delete globalThis.WebApi;
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    async function call(target: string, method: string, args: unknown[] = []) {
        const reply = await dispatchRpc(handle, { target, method, args }, { apiEnabled: true });
        expect(reply.error, `${target}.${method}`).toBeUndefined();
        expect(reply.ok).toBe(true);
        return reply.result;
    }

    it('reads and writes the database', async () => {
        await call('db', 'setFriendLogCurrent', [
            {
                userId: 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
                displayName: 'a',
                trustLevel: 'User',
                friendNumber: 1
            }
        ]);
        const rows = await call('db', 'getFriendLogCurrent');
        expect(rows).toEqual([expect.objectContaining({ userId: 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })]);
    });

    it('runs every config method on an ordinary key', async () => {
        await call('config', 'init');
        const values: [string, unknown][] = [
            ['String', 'text'],
            ['Bool', true],
            ['Int', 42],
            ['Float', 1.5],
            ['Object', { a: 1 }],
            ['Array', [1, 2]]
        ];
        for (const [type, value] of values) {
            await call('config', `set${type}`, [`VRCX_test${type}`, value]);
            expect((await call('config', `get${type}`, [`VRCX_test${type}`, null])).value).toEqual(value);
        }
        await call('config', 'remove', ['VRCX_testString']);
        expect((await call('config', 'getString', ['VRCX_testString', 'gone'])).value).toBe('gone');
    });

    it('reads, writes and removes lastUserLoggedIn', async () => {
        await call('config', 'setString', ['lastUserLoggedIn', USER_ID]);
        expect((await call('config', 'getString', ['lastUserLoggedIn', ''])).value).toBe(USER_ID);
        await call('config', 'remove', ['lastUserLoggedIn']);
        expect((await call('config', 'getString', ['lastUserLoggedIn', null])).value).toBeNull();
    });

    it('forwards a VRChat request', async () => {
        const url = 'https://api.vrchat.cloud/api/1/auth/user';
        expect(await call('webapi', 'Execute', [{ url, method: 'GET' }])).toEqual({
            Item1: 200,
            Item2: JSON.stringify({ echoed: url })
        });
    });

    it('reaches a localhost translation model', async () => {
        const models = createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'local-model' }], path: req.url }));
        });
        await new Promise<void>((done) => models.listen(0, '127.0.0.1', () => done()));
        const fake = globalThis.WebApi;
        globalThis.WebApi = new WebApiShim({ cookies: new CookieStore(), userAgent: 'VRCX test' });
        try {
            const port = (models.address() as AddressInfo).port;
            const reply = await call('webapi', 'Execute', [
                { url: `http://localhost:${port}/v1/models`, method: 'GET' }
            ]);
            expect(reply.Item1).toBe(200);
            expect(JSON.parse(reply.Item2)).toMatchObject({ data: [{ id: 'local-model' }], path: '/v1/models' });
        } finally {
            globalThis.WebApi = fake;
            await new Promise((done) => models.close(done));
        }
    });

    it('answers the update check', async () => {
        expect(await call('update', 'getUpdateInfo', [{ force: false }])).toEqual({ available: false });
    });

    it('reads both caches', async () => {
        expect(await call('usercache', 'get', [USER_ID])).toBeNull();
        expect(await call('entitycache', 'get', ['world', 'wrld_12345678-1234-1234-1234-123456789abc'])).toBeNull();
        expect(
            await call('entitycache', 'getFresh', ['world', 'wrld_12345678-1234-1234-1234-123456789abc'])
        ).toBeNull();
    });

    it('lists, creates and revokes API keys', async () => {
        const created = await call('apikeys', 'create', [{ name: 'test', scopes: ['profile:read'] }]);
        expect(created.key).toEqual(expect.any(String));
        const listed = await call('apikeys', 'list');
        expect(listed.keys).toEqual([expect.objectContaining({ id: created.record.id })]);
        expect(await call('apikeys', 'revoke', [created.record.id])).toBe(true);
    });
});
