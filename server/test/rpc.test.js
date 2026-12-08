/**
 * The generic `/api/rpc` dispatcher (`server/src/rpc.js`) against fake
 * `db`/`config` targets — the dispatch mechanism itself is what's under
 * test, not `database.js`/`config.js`'s real methods (covered by
 * `db.test.js`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { getUpdateInfo, checkForWebBundleUpdate } = vi.hoisted(() => ({
    getUpdateInfo: vi.fn(async () => ({ available: false })),
    checkForWebBundleUpdate: vi.fn(async () => {})
}));
vi.mock('../src/update-release.js', () => ({ getUpdateInfo }));
vi.mock('../src/web-bundle.js', () => ({ checkForWebBundleUpdate }));

import { dispatchRpc } from '../src/rpc.js';

/**
 * @returns {import('../src/db.js').DatabaseHandle}
 */
function fakeHandle() {
    return /** @type {any} */ ({
        database: {
            async echo(value) {
                return value;
            },
            async explode() {
                throw new Error('boom');
            }
        },
        configRepository: {
            async getString(key, fallback) {
                return key === 'known' ? 'value' : fallback;
            }
        }
    });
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
            args: [{ url: '/auth/user' }]
        });
        expect(result).toEqual({
            ok: true,
            result: { status: 200, data: { url: '/auth/user' } }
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
            method: 'echo',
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
        expect(result).toEqual({ ok: true, result: 'value' });
    });

    it('normalises an undefined return to null', async () => {
        const handle = fakeHandle();
        handle.database.noop = async () => undefined;
        const result = await dispatchRpc(handle, {
            target: 'db',
            method: 'noop',
            args: []
        });
        expect(result).toEqual({ ok: true, result: null });
    });

    it('treats a missing args array as no arguments', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'echo'
        });
        // echo(undefined) returns undefined, normalised to null (see the
        // "normalises an undefined return to null" case above).
        expect(result).toEqual({ ok: true, result: null });
    });

    it('returns ok:false instead of throwing when the method throws', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'db',
            method: 'explode',
            args: []
        });
        expect(result).toEqual({ ok: false, error: 'boom' });
    });

    it('rejects an unknown target', async () => {
        const result = await dispatchRpc(fakeHandle(), {
            target: 'bogus',
            method: 'echo',
            args: []
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/unknown rpc target/i);
    });

    it('rejects every Object.prototype name as a target without touching the handle', async () => {
        const handle = /** @type {any} */ (fakeHandle());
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
    /**
     * @returns {{ handle: import('../src/db.js').DatabaseHandle; calls: unknown[][] }}
     */
    function recordingHandle() {
        /** @type {unknown[][]} */
        const calls = [];
        const record =
            (name) =>
            async (...args) => {
                calls.push([name, ...args]);
                return null;
            };
        const handle = /** @type {any} */ ({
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
        });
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
