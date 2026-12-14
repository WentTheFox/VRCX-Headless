/**
 * Who may use the device routes: a desktop's bearer session only. A browser's
 * session cookie is refused with 403 before the body is read, so a web page
 * cannot register a device, take or release the seat, forget a device or
 * inject game-log lines; nor can it trade its cookie for a bearer token.
 */
import http from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createHttpServer } from '../../src/http-server.ts';
import { hello, scratchDatabase, signedInServer } from './fixtures.ts';

const device = hello();
const BODIES: Record<string, unknown> = {
    hello: device,
    events: { ...device, first: 1, events: [] },
    'release-seat': { deviceId: device.deviceId },
    forget: { deviceId: device.deviceId }
};

/**
 * Sends the headers and part of a body that never ends, and resolves with the
 * status: a route that waited for the body would never answer.
 */
function statusWithoutBody(origin: string, route: string, headers: Record<string, string>): Promise<number> {
    const url = new URL(route, origin);
    return new Promise((resolve, reject) => {
        const req = http.request(
            url,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': '100000', ...headers }
            },
            (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
                req.destroy();
            }
        );
        req.on('error', (err) => {
            if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') {
                reject(err);
            }
        });
        req.write('{"deviceId":');
    });
}

describe('device routes and sessions', () => {
    let server: Awaited<ReturnType<typeof signedInServer>>;

    beforeAll(async () => {
        server = await signedInServer();
    });

    afterAll(async () => {
        await server.close();
    });

    for (const route of Object.keys(BODIES)) {
        const path = `/api/device/${route}`;

        it(`refuses ${route} with the session cookie, before reading the body`, async () => {
            // Same-origin, so the cross-origin rule lets it through: the route itself refuses it.
            expect(
                await statusWithoutBody(server.origin, path, {
                    Cookie: server.cookie,
                    'Sec-Fetch-Site': 'same-origin'
                })
            ).toBe(403);
        });

        it(`accepts ${route} with a bearer token for the same session`, async () => {
            await server.post('/api/device/hello', device);
            const response = await server.post(path, BODIES[route]);
            expect(response.status).toBe(200);
        });

        it(`refuses ${route} without a session, and with a forged token`, async () => {
            expect((await server.post(path, BODIES[route], {})).status).toBe(401);
            expect((await server.post(path, BODIES[route], { Authorization: 'Bearer forged' })).status).toBe(401);
        });
    }

    // A server made without the device channel must not take a desktop's lines and store none of them.
    it('answers 404 on every device route of a server given no device channel', async () => {
        const bare = await signedInServer({ deviceChannel: undefined });
        try {
            for (const route of Object.keys(BODIES)) {
                expect((await bare.post(`/api/device/${route}`, BODIES[route])).status).toBe(404);
            }
        } finally {
            await bare.close();
        }
    });

    it('answers 400 for a body that is not JSON or does not match its schema', async () => {
        const auth = { Authorization: `Bearer ${server.token}`, 'Content-Type': 'application/json' };
        const notJson = await fetch(`${server.origin}/api/device/hello`, { method: 'POST', headers: auth, body: '{' });
        expect(notJson.status).toBe(400);
        const wrong = await server.post('/api/device/hello', { ...device, deviceId: 'not-a-uuid' });
        expect(wrong.status).toBe(400);
        expect((await wrong.json()).error).toContain('deviceId');
        await server.post('/api/device/hello', device);
        const badBatch = await server.post('/api/device/events', {
            ...device,
            first: 1,
            events: [
                { kind: 'log', n: 1, replay: false, item: ['output_log.txt', '2026-12-10T10:00:00.000Z', 'location'] },
                { kind: 'log', n: 2, replay: false, item: ['too', 'short'] }
            ]
        });
        expect(badBatch.status).toBe(400);
        expect(await badBatch.json()).toMatchObject({
            ok: false,
            index: 1,
            reason: 'invalid-event'
        });
    });

    it('answers 404 for another route or method under /api/device/', async () => {
        expect((await server.post('/api/device/other', {})).status).toBe(404);
        const get = await fetch(`${server.origin}/api/device/hello`, {
            headers: { Authorization: `Bearer ${server.token}` }
        });
        expect(get.status).toBe(404);
    });

    it('does not let /api/session/refresh trade a cookie for a bearer token', async () => {
        const response = await server.post(
            '/api/session/refresh',
            {},
            { Cookie: server.cookie, Origin: server.origin }
        );
        expect(response.status).toBe(401);
        expect(await response.json()).not.toHaveProperty('token');
    });
});

describe('device routes before the server is ready', () => {
    it('answer 503 with Retry-After while the stores are restored', async () => {
        let markReady: () => void;
        const ready = new Promise<void>((resolve) => {
            markReady = resolve;
        });
        const db = await scratchDatabase();
        const { server, closeSockets } = await createHttpServer(db.handle, { publicOrigin: null, ready });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        try {
            const port = (server.address() as import('node:net').AddressInfo).port;
            const response = await fetch(`http://127.0.0.1:${port}/api/device/hello`, { method: 'POST' });
            expect(response.status).toBe(503);
            expect(response.headers.get('retry-after')).toBe('5');
        } finally {
            markReady();
            closeSockets(true);
            await new Promise((resolve) => server.close(resolve));
            await db.close();
        }
    });
});
