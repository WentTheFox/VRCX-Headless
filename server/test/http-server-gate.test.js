/**
 * `createHttpServer`'s optional startup gate. `serve` starts listening before
 * the database is open (during the startup backup), so requests have to wait
 * on `options.ready` instead of hitting an unopened handle - or, worse, the
 * client getting ECONNREFUSED. This covers both outcomes: held then served,
 * and 503 when startup fails.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { createHttpServer } from '../src/http-server.js';

/** @type {import('node:http').Server[]} */
let servers = [];

/**
 * @returns {{ promise: Promise<void>; resolve: (value?: any) => void; reject: (reason?: any) => void }}
 */
function deferred() {
    /** @type {(value?: any) => void} */
    let resolve;
    /** @type {(reason?: any) => void} */
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/**
 * @param {Promise<void>} ready
 * @returns {Promise<string>} Origin
 */
async function startGatedServer(ready) {
    // Avoids `hasServerTotp` needing a real database once the gate opens.
    process.env.VRCX_SERVER_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
    const handle = {
        databasePath: '/tmp/VRCX.sqlite3',
        configRepository: null
    };
    const { server } = await createHttpServer(handle, { ready });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    return `http://127.0.0.1:${server.address().port}`;
}

afterEach(async () => {
    delete process.env.VRCX_SERVER_TOTP_SECRET;
    for (const server of servers) {
        await new Promise((resolve) => server.close(resolve));
    }
    servers = [];
});

describe('createHttpServer startup gate', () => {
    it('holds a request until ready resolves, then serves it', async () => {
        const gate = deferred();
        const origin = await startGatedServer(gate.promise);

        let settled = false;
        const pending = fetch(`${origin}/definitely-not-a-route`, { method: 'POST' }).finally(() => {
            settled = true;
        });

        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(settled).toBe(false);

        gate.resolve();
        const response = await pending;
        expect(settled).toBe(true);
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ ok: false, error: 'Not found' });
    });

    it('answers held requests with 503 when startup fails', async () => {
        const gate = deferred();
        const origin = await startGatedServer(gate.promise);

        const pending = fetch(`${origin}/definitely-not-a-route`);
        await new Promise((resolve) => setTimeout(resolve, 50));
        gate.reject(new Error('database unavailable'));

        const response = await pending;
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ ok: false, error: 'Server failed to start' });
    });
});
