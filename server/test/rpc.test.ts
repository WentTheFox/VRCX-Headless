/**
 * The generic `/api/rpc` dispatcher (`server/src/rpc.ts`) against fake
 * `db`/`config` targets — the dispatch mechanism itself is what's under
 * test, not `database.js`/`config.js`'s real methods (covered by
 * `db.test.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { getUpdateInfo, checkForWebBundleUpdate } = vi.hoisted(() => ({
    getUpdateInfo: vi.fn(async () => ({ available: false })),
    checkForWebBundleUpdate: vi.fn(async () => {})
}));
vi.mock('../src/update-release.ts', () => ({
    getUpdateInfo,
    REPO_CONFIG_KEY: 'VRCX_forkUpdateRepo',
    isClientUpdateRepoAllowed: () => process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO === '1'
}));
vi.mock('../src/web-bundle.ts', () => ({ checkForWebBundleUpdate }));

import { dispatchRpc } from '../src/rpc.ts';

function fakeHandle(): import('../src/db/database.ts').DatabaseHandle {
    return {
        // Real method names: the db target runs only what the database manifest lists.
        database: {
            async getUserMemo(value) {
                return value;
            },
            async getWorldMemo() {
                throw new Error('boom');
            }
        },
        configRepository: {
            async getString(key, fallback) {
                return key === 'known' ? 'value' : fallback;
            }
        }
    } as any;
}

describe('dispatchRpc', () => {
    afterEach(() => {
        delete globalThis.WebApi;
    });

    it('dispatches to the webapi target, backed by globalThis.WebApi', async () => {
        globalThis.WebApi = {
            async Execute(options) {
                return { status: 200, data: options };
            }
        };
        const result = await dispatchRpc(fakeHandle(), {
            target: 'webapi',
            method: 'Execute',
            args: [{ url: 'https://api.vrchat.cloud/api/1/auth/user' }]
        });
        expect(result).toEqual({
            ok: true,
            result: { status: 200, data: { url: 'https://api.vrchat.cloud/api/1/auth/user' } }
        });
    });

    it('returns ok:false for the webapi target when it is not installed', async () => {
        delete globalThis.WebApi;
        const result = await dispatchRpc(fakeHandle(), {
            target: 'webapi',
            method: 'Execute',
            args: []
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/not available/i);
    });

    it('dispatches to the db target and returns the result', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'getUserMemo',
            args: ['hello']
        });
        expect(result).toEqual({ ok: true, result: 'hello' });
    });

    it('dispatches to the config target', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'config',
            method: 'getString',
            args: ['known', '']
        });
        expect(result).toEqual({ ok: true, result: { value: 'value', version: 0 } });
    });

    it('normalises an undefined return to null', async () => {
        const handle = fakeHandle();
        handle.database.getAvatarMemoDB = async () => undefined;
        const result = await dispatchRpc(handle, {
            target: 'db',
            method: 'getAvatarMemoDB',
            args: []
        });
        expect(result).toEqual({ ok: true, result: null });
    });

    it('treats a missing args array as no arguments', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'getUserMemo'
        });
        // getUserMemo(undefined) returns undefined, normalised to null (see the
        // "normalises an undefined return to null" case above).
        expect(result).toEqual({ ok: true, result: null });
    });

    it('returns ok:false instead of throwing when the method throws', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'getWorldMemo',
            args: []
        });
        expect(result).toEqual({ ok: false, error: 'boom' });
    });

    it('rejects an unknown target', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'bogus',
            method: 'getUserMemo',
            args: []
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/unknown rpc target/i);
    });

    it('rejects every Object.prototype name as a target without touching the handle', async () => {
        const handle = fakeHandle() as any;
        handle.close = vi.fn();
        for (const target of Object.getOwnPropertyNames(Object.prototype)) {
            const result = await dispatchRpc(handle, {
                target,
                method: 'close',
                args: []
            });
            expect(result, target).toEqual({
                ok: false,
                error: `Unknown RPC target: ${JSON.stringify(target)}`
            });
        }
        expect(handle.close).not.toHaveBeenCalled();
    });

    it('passes only force from the client to the update checks', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'update',
            method: 'getUpdateInfo',
            args: [{ force: true, manual: true }]
        });
        expect(result.ok).toBe(true);
        expect(getUpdateInfo).toHaveBeenCalledWith({ force: true });
        expect(checkForWebBundleUpdate).toHaveBeenCalledWith({ force: true });
    });

    it('rejects an unknown method', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'doesNotExist',
            args: []
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/unknown rpc method/i);
    });

    it('rejects non-function properties like constructor', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'constructor',
            args: []
        });
        expect(result.ok).toBe(false);
    });

    it('rejects a non-string method', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 42,
            args: []
        });
        expect(result).toEqual({
            ok: false,
            error: 'RPC method must be a string'
        });
    });
});

describe('dispatchRpc db policy', () => {
    function recordingHandle(): { handle: import('../src/db/database.ts').DatabaseHandle; calls: unknown[][] } {
        const calls: unknown[][] = [];
        const record =
            (name) =>
            async (...args) => {
                calls.push([name, ...args]);
                return null;
            };
        const handle = {
            database: {
                begin: record('begin'),
                commit: record('commit'),
                upgradeDatabaseVersion: record('upgradeDatabaseVersion'),
                fixNegativeGPS: record('fixNegativeGPS'),
                vacuum: record('vacuum'),
                setMaxTableSize: record('setMaxTableSize'),
                lookupFeedDatabase: record('lookupFeedDatabase'),
                searchGameLogDatabase: record('searchGameLogDatabase')
            },
            configRepository: {}
        } as any;
        return { handle, calls };
    }

    it.each(['begin', 'commit', 'upgradeDatabaseVersion', 'fixNegativeGPS'])(
        'refuses the server-only method %s without running it',
        async (method) => {
            const { handle, calls } = recordingHandle();
            const result = await dispatchRpc(handle, { target: 'db', method, args: [] });
            expect(result).toEqual({ ok: false, error: `database.${method} is run by the server only` });
            expect(calls).toEqual([]);
        }
    );

    it('refuses a facade method the manifest does not list, as an old client might call', async () => {
        const { handle, calls } = recordingHandle();
        handle.database.methodUpstreamAddedLater = async () => calls.push(['methodUpstreamAddedLater']);
        const result = await dispatchRpc(handle, { target: 'db', method: 'methodUpstreamAddedLater', args: [] });
        expect(result).toEqual({
            ok: false,
            error: 'database.methodUpstreamAddedLater is not in the manifest; an old client?'
        });
        expect(calls).toEqual([]);
    });

    it.each(['setFriendLogCurrent', 'addGPSToDatabase', 'setUserProfile'])(
        'refuses the event method %s, whose rows the server commits',
        async (method) => {
            const { handle, calls } = recordingHandle();
            handle.database[method] = async (...args) => calls.push([method, ...args]);
            const result = await dispatchRpc(handle, { target: 'db', method, args: [{ userId: 'x' }] });
            expect(result).toEqual({ ok: false, error: `database.${method} is committed by the server` });
            expect(calls).toEqual([]);
        }
    );

    it.each([
        ['addFriendLogHistory', { type: 'Friend' }],
        ['addFriendLogHistory', { type: 'DisplayName' }]
    ])('answers a %s the server derives itself ok, writing nothing', async (method, entry) => {
        const { handle, calls } = recordingHandle();
        handle.database[method] = async (...args) => calls.push([method, ...args]);
        const result = await dispatchRpc(handle, { target: 'db', method, args: [entry] });
        expect(result).toEqual({ ok: true, result: null });
        expect(calls).toEqual([]);
    });

    it.each([
        ['addNotificationToDatabase', { type: 'groupChange' }],
        ['addNotificationToDatabase', { type: 'invite' }],
        ['addGamelogLocationToDatabase', { created_at: '2026-12-10T10:00:00.000Z', location: 'wrld_1:1' }]
    ])('refuses a %s a client sends: the server writes every such row itself', async (method, entry) => {
        const { handle, calls } = recordingHandle();
        handle.database[method] = async (...args) => calls.push([method, ...args]);
        const result = await dispatchRpc(handle, { target: 'db', method, args: [entry] });
        expect(result).toEqual({ ok: false, error: `database.${method} is committed by the server` });
        expect(calls).toEqual([]);
    });

    it('refuses a friend-log entry of a type no rule names', async () => {
        const { handle, calls } = recordingHandle();
        handle.database.addFriendLogHistory = async (...args) => calls.push(['addFriendLogHistory', ...args]);
        const refused = await dispatchRpc(handle, {
            target: 'db',
            method: 'addFriendLogHistory',
            args: [{ type: 'Invented' }]
        });
        expect(refused).toEqual({ ok: false, error: 'database.addFriendLogHistory: a client may not make this call' });
        const allowed = await dispatchRpc(handle, {
            target: 'db',
            method: 'addFriendLogHistory',
            args: [{ type: 'FriendRequest' }]
        });
        expect(allowed.ok).toBe(true);
        expect(calls).toEqual([['addFriendLogHistory', { type: 'FriendRequest' }]]);
    });

    it('still runs maintenance a user can trigger', async () => {
        const { handle, calls } = recordingHandle();
        const result = await dispatchRpc(handle, { target: 'db', method: 'vacuum', args: [] });
        expect(result.ok).toBe(true);
        expect(calls).toEqual([['vacuum']]);
    });

    it('clamps row limits to the range upstream settings allow', async () => {
        const { handle, calls } = recordingHandle();
        await dispatchRpc(handle, { target: 'db', method: 'setMaxTableSize', args: [10_000_000] });
        await dispatchRpc(handle, { target: 'db', method: 'setMaxTableSize', args: ['lots'] });
        await dispatchRpc(handle, { target: 'db', method: 'lookupFeedDatabase', args: [{}, [], 1e9] });
        await dispatchRpc(handle, { target: 'db', method: 'lookupFeedDatabase', args: [{}, []] });
        await dispatchRpc(handle, { target: 'db', method: 'searchGameLogDatabase', args: ['x', {}, [], 250.7] });
        expect(calls).toEqual([
            ['setMaxTableSize', 10000],
            ['setMaxTableSize', 100],
            ['lookupFeedDatabase', {}, [], 10000],
            ['lookupFeedDatabase', {}, []],
            ['searchGameLogDatabase', 'x', {}, [], 250]
        ]);
    });
});

describe('dispatchRpc db arguments', () => {
    const SIGNED_IN = 'usr_11111111-2222-3333-4444-555555555555';
    const OTHER = 'usr_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    function recordingHandle(): { handle: import('../src/db/database.ts').DatabaseHandle; calls: unknown[][] } {
        const calls: unknown[][] = [];
        const record =
            (name) =>
            async (...args) => {
                calls.push([name, ...args]);
                return null;
            };
        const handle = {
            database: Object.fromEntries(
                [
                    'initUserTables',
                    'getAllUserStats',
                    'setFriendLogCurrentArray',
                    'getAvatarHistory',
                    'deleteGameLogInstance'
                ].map((name) => [name, record(name)])
            ),
            configRepository: {}
        } as any;
        return { handle, calls };
    }

    /** The server's own jar, answering `auth/user` as `jarUserId`. */
    function installJar(jarUserId: string | null) {
        const requests: unknown[] = [];
        globalThis.WebApi = {
            async Execute(options) {
                requests.push(options);
                return jarUserId
                    ? { Item1: 200, Item2: JSON.stringify({ id: jarUserId }) }
                    : { Item1: 401, Item2: '{"error":{}}' };
            }
        };
        return requests;
    }

    afterEach(() => {
        delete globalThis.WebApi;
    });

    function call(handle, method: string, args: unknown[], currentUserId?: string) {
        return dispatchRpc(
            handle,
            { target: 'db', method, args },
            { getCurrentUser: () => (currentUserId ? { id: currentUserId } : undefined) }
        );
    }

    it.each(['configs /*', 'cookies /*', 'usr_not-a-uuid', OTHER, 42, '8JoV9XEdp', '8JoV9XEdpoX'])(
        'skips initUserTables(%j) without reaching the facade',
        async (userId) => {
            installJar(SIGNED_IN);
            const { handle, calls } = recordingHandle();
            expect(await call(handle, 'initUserTables', [userId], SIGNED_IN)).toEqual({ ok: true, result: null });
            expect(calls).toEqual([]);
        }
    );

    it('runs initUserTables for the signed-in id without asking VRChat', async () => {
        const requests = installJar(null);
        const { handle, calls } = recordingHandle();
        expect((await call(handle, 'initUserTables', [SIGNED_IN], SIGNED_IN)).ok).toBe(true);
        expect(calls).toEqual([['initUserTables', SIGNED_IN]]);
        expect(requests).toEqual([]);
    });

    it('runs initUserTables for the jar user when the server is not signed in', async () => {
        const requests = installJar(SIGNED_IN);
        const { handle, calls } = recordingHandle();
        await call(handle, 'initUserTables', [SIGNED_IN]);
        await call(handle, 'initUserTables', [OTHER]);
        expect(calls).toEqual([['initUserTables', SIGNED_IN]]);
        expect(requests[0]).toMatchObject({ method: 'GET', url: expect.stringMatching(/\/auth\/user$/) });
    });

    it('runs initUserTables for the jar user after an account switch', async () => {
        installJar(OTHER);
        const { handle, calls } = recordingHandle();
        await call(handle, 'initUserTables', [OTHER], SIGNED_IN);
        expect(calls).toEqual([['initUserTables', OTHER]]);
    });

    it('runs initUserTables for a signed-in legacy 10-character id', async () => {
        installJar(null);
        const { handle, calls } = recordingHandle();
        await call(handle, 'initUserTables', ['8JoV9XEdpo'], '8JoV9XEdpo');
        expect(calls).toEqual([['initUserTables', '8JoV9XEdpo']]);
    });

    it('skips initUserTables when VRChat does not answer in time', async () => {
        vi.useFakeTimers();
        try {
            globalThis.WebApi = { Execute: () => new Promise(() => {}) };
            const { handle, calls } = recordingHandle();
            const reply = call(handle, 'initUserTables', [OTHER], SIGNED_IN);
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await reply).toEqual({ ok: true, result: null });
            expect(calls).toEqual([]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('skips initUserTables when the jar cannot be asked', async () => {
        const { handle, calls } = recordingHandle();
        expect(await call(handle, 'initUserTables', [OTHER], SIGNED_IN)).toEqual({ ok: true, result: null });
        expect(calls).toEqual([]);
    });

    it.each([
        [["x') UNION SELECT key,value,0,0,'',0 FROM configs /*"], []],
        ['usr_1', []],
        [['8JoV9XEdp'], []],
        [['8JoV9XEdpoX'], []],
        [[SIGNED_IN], 'name'],
        [[SIGNED_IN], [42]]
    ])('refuses getAllUserStats(%j, %j)', async (userIds, displayNames) => {
        const { handle, calls } = recordingHandle();
        const result = await call(handle, 'getAllUserStats', [userIds, displayNames]);
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/^database\.getAllUserStats: /);
        expect(calls).toEqual([]);
    });

    it('passes getAllUserStats with user ids, legacy ids and any display names', async () => {
        const { handle, calls } = recordingHandle();
        const result = await call(handle, 'getAllUserStats', [[SIGNED_IN, '8JoV9XEdpo'], ["O'Brien"]]);
        expect(result.ok).toBe(true);
        expect(calls).toHaveLength(1);
    });

    it.each(['0); DROP TABLE x; --', 1.5, Number.NaN, undefined])(
        'refuses setFriendLogCurrentArray with friendNumber %j',
        async (friendNumber) => {
            const { handle, calls } = recordingHandle();
            const result = await call(handle, 'setFriendLogCurrentArray', [
                [{ userId: SIGNED_IN, displayName: 'a', trustLevel: 'User', friendNumber }]
            ]);
            expect(result.ok).toBe(false);
            expect(calls).toEqual([]);
        }
    );

    it('refuses setFriendLogCurrentArray without an array of rows', async () => {
        const { handle } = recordingHandle();
        expect((await call(handle, 'setFriendLogCurrentArray', ['rows'])).ok).toBe(false);
        expect((await call(handle, 'setFriendLogCurrentArray', [[null]])).ok).toBe(false);
    });

    it('refuses even a well-formed setFriendLogCurrentArray: the server commits the friend list', async () => {
        const { handle, calls } = recordingHandle();
        const rows = [{ userId: SIGNED_IN, displayName: 'a', trustLevel: 'User', friendNumber: 0 }];
        expect(await call(handle, 'setFriendLogCurrentArray', [rows])).toEqual({
            ok: false,
            error: 'database.setFriendLogCurrentArray is committed by the server'
        });
        expect(calls).toEqual([]);
    });

    it('refuses getAvatarHistory with a crafted user id, and clamps its limit', async () => {
        const { handle, calls } = recordingHandle();
        expect((await call(handle, 'getAvatarHistory', ["x' OR 1=1 --"])).ok).toBe(false);
        await call(handle, 'getAvatarHistory', [SIGNED_IN, '1; --']);
        await call(handle, 'getAvatarHistory', [SIGNED_IN, 10_000_000]);
        await call(handle, 'getAvatarHistory', [SIGNED_IN]);
        expect(calls).toEqual([
            ['getAvatarHistory', SIGNED_IN, undefined],
            ['getAvatarHistory', SIGNED_IN, 10000],
            ['getAvatarHistory', SIGNED_IN]
        ]);
    });

    it('refuses deleteGameLogInstance unless every event is an integer', async () => {
        const { handle, calls } = recordingHandle();
        const input = { id: SIGNED_IN, displayName: 'a', location: 'wrld_1:1' };
        expect((await call(handle, 'deleteGameLogInstance', [{ ...input, events: ['1) OR (1=1'] }])).ok).toBe(false);
        expect((await call(handle, 'deleteGameLogInstance', [{ ...input }])).ok).toBe(false);
        expect((await call(handle, 'deleteGameLogInstance', [null])).ok).toBe(false);
        expect((await call(handle, 'deleteGameLogInstance', [{ ...input, events: [1, 2] }])).ok).toBe(true);
        expect(calls).toEqual([['deleteGameLogInstance', { ...input, events: [1, 2] }]]);
    });
});

describe('dispatchRpc update repository key', () => {
    afterEach(() => {
        delete process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO;
    });

    function configHandle() {
        const stored = new Map([['vrcx_forkupdaterepo', 'me/my-fork']]);
        return {
            stored,
            handle: {
                database: {},
                configRepository: {
                    async getString(key, fallback) {
                        return stored.get(String(key).toLowerCase()) ?? fallback;
                    },
                    async setString(key, value) {
                        stored.set(String(key).toLowerCase(), value);
                    },
                    async remove(key) {
                        stored.delete(String(key).toLowerCase());
                    }
                }
            } as any
        };
    }

    it.each(['VRCX_forkUpdateRepo', 'vrcx_FORKUPDATEREPO'])('refuses a client write to %s', async (key) => {
        const { stored, handle } = configHandle();
        const result = await dispatchRpc(handle, {
            target: 'config',
            method: 'setString',
            args: [key, 'attacker/repo']
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/read-only: VRCX_forkUpdateRepo.*VRCX_UPDATE_REPO/);
        expect(stored.get('vrcx_forkupdaterepo')).toBe('me/my-fork');
    });

    it('refuses a client remove of the key', async () => {
        const { stored, handle } = configHandle();
        const result = await dispatchRpc(handle, {
            target: 'config',
            method: 'remove',
            args: ['VRCX_forkUpdateRepo']
        });
        expect(result.ok).toBe(false);
        expect(stored.has('vrcx_forkupdaterepo')).toBe(true);
    });

    it('still lets a client read the key', async () => {
        const { handle } = configHandle();
        const result = await dispatchRpc(handle, {
            target: 'config',
            method: 'getString',
            args: ['VRCX_forkUpdateRepo', '']
        });
        expect(result).toEqual({ ok: true, result: { value: 'me/my-fork', version: 0 } });
    });

    it('lets the write through when the operator allows clients to choose', async () => {
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        const { stored, handle } = configHandle();
        const result = await dispatchRpc(handle, {
            target: 'config',
            method: 'setString',
            args: ['VRCX_forkUpdateRepo', 'other/repo']
        });
        expect(result.ok).toBe(true);
        expect(stored.get('vrcx_forkupdaterepo')).toBe('other/repo');
    });
});

describe('dispatchRpc method allow-lists', () => {
    afterEach(() => {
        delete globalThis.WebApi;
    });

    function everythingHandle() {
        const fn = vi.fn(async () => 'ran');
        const bag = new Proxy({}, { get: (_target, name) => (name === 'then' ? undefined : fn) });
        return { fn, handle: { database: bag, configRepository: bag } as any };
    }

    it.each(['GetCookies', 'SetCookies', 'ClearCookies', 'ExecuteJson', 'constructor', 'toString'])(
        'refuses webapi.%s',
        async (method) => {
            const execute = vi.fn();
            globalThis.WebApi = {
                Execute: execute,
                GetCookies: execute,
                SetCookies: execute,
                ClearCookies: execute,
                ExecuteJson: execute
            };
            const result = await dispatchRpc(fakeHandle(), { target: 'webapi', method, args: [] });
            expect(result).toEqual({ ok: false, error: `Unknown RPC method: webapi.${method}` });
            expect(execute).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['config', 'transform'],
        ['config', 'constructor'],
        ['config', 'snapshotAll'],
        ['update', 'resolveRepo'],
        ['usercache', 'set'],
        ['entitycache', 'write'],
        ['db', 'constructor'],
        ['db', '__proto__']
    ])('refuses %s.%s even where the target has it', async (target, method) => {
        const { fn, handle } = everythingHandle();
        const result = await dispatchRpc(handle, { target, method, args: [] });
        expect(result).toEqual({ ok: false, error: `Unknown RPC method: ${target}.${method}` });
        expect(fn).not.toHaveBeenCalled();
    });

    it('refuses apikeys methods outside its list', async () => {
        const result = await dispatchRpc(
            fakeHandle(),
            { target: 'apikeys', method: 'authenticate', args: [] },
            { apiEnabled: true }
        );
        expect(result).toEqual({ ok: false, error: 'Unknown RPC method: apikeys.authenticate' });
    });

    it.each([
        'https://api.vrchat.cloud/api/1/auth',
        'https://api.vrchat.cloud/api/1/auth?foo=1',
        'https://vrchat.example.test/api/1/auth',
        'https://api.vrchat.cloud/api/1/auth/',
        'https://api.vrchat.cloud/api/1/%61uth',
        'https://api.vrchat.cloud/API/1/Auth',
        'https://api.vrchat.cloud/api/1//auth',
        'https://api.vrchat.cloud/api/1/x/../auth'
    ])('answers GET %s itself without asking VRChat', async (url) => {
        const execute = vi.fn();
        globalThis.WebApi = { Execute: execute };
        const result = await dispatchRpc(fakeHandle(), {
            target: 'webapi',
            method: 'Execute',
            args: [{ url, method: 'GET' }]
        });
        expect(result).toEqual({ ok: true, result: { Item1: 200, Item2: '{"ok":true,"token":"headless"}' } });
        expect(execute).not.toHaveBeenCalled();
    });

    it.each([
        { url: 'https://api.vrchat.cloud/api/1/auth/user', method: 'GET' },
        { url: 'https://api.vrchat.cloud/api/1/auth', method: 'PUT' },
        { url: 'not a url', method: 'GET' }
    ])('forwards other requests (%j), with the policy that completes a saved login', async (options) => {
        const execute = vi.fn(async () => ({ Item1: 200, Item2: '{}' }));
        globalThis.WebApi = { Execute: execute };
        await dispatchRpc(fakeHandle(), { target: 'webapi', method: 'Execute', args: [options] });
        expect(execute).toHaveBeenCalledWith(options, {
            checkUrl: expect.any(Function),
            substitutePassword: expect.any(Function)
        });
    });
});

describe('dispatchRpc config keys', () => {
    afterEach(() => {
        delete process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO;
    });

    function storeHandle(initial: Record<string, unknown> = {}) {
        const stored = new Map(Object.entries(initial).map(([key, value]) => [key.toLowerCase(), value]));
        const read = async (key, fallback = null) =>
            stored.has(String(key).toLowerCase()) ? stored.get(String(key).toLowerCase()) : fallback;
        const write = async (key, value) => {
            stored.set(String(key).toLowerCase(), value);
        };
        const configRepository = {
            async init() {},
            async remove(key) {
                stored.delete(String(key).toLowerCase());
            }
        };
        for (const type of ['String', 'Bool', 'Int', 'Float', 'Object', 'Array']) {
            configRepository[`get${type}`] = read;
            configRepository[`set${type}`] = write;
        }
        return { stored, handle: { database: {}, configRepository } as any };
    }

    const SERVER_ONLY = [
        'VRCX_ServerTotpSecret',
        'vrcx_serversessionsecret',
        'VRCX_SERVERAPIKEYS',
        'VRCXHeadless_ActivitySessionRules',
        'Seen_Avatars_Backfill_Cursor'
    ];

    it.each(SERVER_ONLY)('reads %s as the default', async (key) => {
        const { handle } = storeHandle({ [key]: 'secret' });
        for (const method of ['getString', 'getObject', 'getArray']) {
            expect(await dispatchRpc(handle, { target: 'config', method, args: [key, 'fallback'] })).toEqual({
                ok: true,
                result: { value: 'fallback', version: 0 }
            });
        }
        // An array key stores under the same name (`String(['k'])`).
        expect(await dispatchRpc(handle, { target: 'config', method: 'getString', args: [[key], 'fallback'] })).toEqual(
            {
                ok: true,
                result: { value: 'fallback', version: 0 }
            }
        );
    });

    it.each(SERVER_ONLY)('refuses writes to %s', async (key) => {
        const { stored, handle } = storeHandle({ [key]: 'secret' });
        for (const [method, args] of [
            ['setString', [key, 'x']],
            ['setObject', [[key], {}]],
            ['remove', [key]]
        ] as const) {
            const result = await dispatchRpc(handle, { target: 'config', method, args });
            expect(result.ok, method).toBe(false);
            expect(result.error).toMatch(/server-only/);
        }
        expect(stored.get(key.toLowerCase())).toBe('secret');
    });

    it.each(['VRCX_databaseVersion', 'enablePrimaryPassword', 'VRCX_forkUpdateRepo'])(
        'lets a client read %s',
        async (key) => {
            const { handle } = storeHandle({ VRCX_databaseVersion: 16, VRCX_forkUpdateRepo: 'me/fork' });
            expect((await dispatchRpc(handle, { target: 'config', method: 'getString', args: [key, ''] })).ok).toBe(
                true
            );
        }
    );

    it.each([
        ['setInt', 'VRCX_databaseVersion', 1],
        ['setBool', 'ENABLEPRIMARYPASSWORD', true],
        ['remove', 'vrcx_databaseversion', undefined]
    ])('answers %s(%s) ok and stores nothing', async (method, key, value) => {
        const { stored, handle } = storeHandle({ VRCX_databaseVersion: 16, enablePrimaryPassword: false });
        const result = await dispatchRpc(handle, {
            target: 'config',
            method,
            args: value === undefined ? [key] : [key, value]
        });
        expect(result).toEqual({ ok: true, result: { version: 0 } });
        expect(stored.get('vrcx_databaseversion')).toBe(16);
        expect(stored.get('enableprimarypassword')).toBe(false);
    });

    it('reads enablePrimaryPassword as false whatever is stored', async () => {
        const { handle } = storeHandle({ enablePrimaryPassword: true });
        expect(
            await dispatchRpc(handle, { target: 'config', method: 'getBool', args: ['enablePrimaryPassword', false] })
        ).toEqual({
            ok: true,
            result: { value: false, version: 0 }
        });
    });

    it('refuses a write to the update repository, unless the operator allows it', async () => {
        const { stored, handle } = storeHandle({ VRCX_forkUpdateRepo: 'me/fork' });
        const refused = await dispatchRpc(handle, {
            target: 'config',
            method: 'setString',
            args: ['VRCX_forkUpdateRepo', 'x/y']
        });
        expect(refused.ok).toBe(false);
        expect(stored.get('vrcx_forkupdaterepo')).toBe('me/fork');
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        const allowed = await dispatchRpc(handle, {
            target: 'config',
            method: 'setString',
            args: ['VRCX_forkUpdateRepo', 'x/y']
        });
        expect(allowed.ok).toBe(true);
        expect(stored.get('vrcx_forkupdaterepo')).toBe('x/y');
    });

    it('answers config.init as a no-op without calling the server repository, and refuses arguments', async () => {
        const { handle } = storeHandle();
        const init = vi.fn(async () => {
            throw new Error('config.init must not reach the repository');
        });
        handle.configRepository.init = init;
        expect(await dispatchRpc(handle, { target: 'config', method: 'init' })).toEqual({ ok: true, result: null });
        expect(await dispatchRpc(handle, { target: 'config', method: 'init', args: [] })).toEqual({
            ok: true,
            result: null
        });
        expect(await dispatchRpc(handle, { target: 'config', method: 'init', args: ['extra'] })).toEqual({
            ok: false,
            error: 'config.init takes no arguments'
        });
        expect(await dispatchRpc(handle, { target: 'config', method: 'init', args: 'extra' })).toEqual({
            ok: false,
            error: 'config.init takes no arguments'
        });
        expect(init).not.toHaveBeenCalled();
    });

    it('reads, writes and removes an ordinary key', async () => {
        const { stored, handle } = storeHandle();
        expect(
            (await dispatchRpc(handle, { target: 'config', method: 'setString', args: ['lastUserLoggedIn', 'usr_1'] }))
                .ok
        ).toBe(true);
        expect(
            await dispatchRpc(handle, { target: 'config', method: 'getString', args: ['lastUserLoggedIn', ''] })
        ).toEqual({
            ok: true,
            result: { value: 'usr_1', version: 0 }
        });
        expect((await dispatchRpc(handle, { target: 'config', method: 'remove', args: ['lastUserLoggedIn'] })).ok).toBe(
            true
        );
        expect(stored.has('lastuserloggedin')).toBe(false);
        expect((await dispatchRpc(handle, { target: 'config', method: 'init', args: [] })).ok).toBe(true);
    });
});
