/**
 * The VRChat lookups device lines cause: none for a replayed line, and for
 * live lines a per-minute budget and a cache of users VRChat reported
 * missing. A skipped lookup is a local failure that raises no unhandled
 * rejection.
 */
import { createServer } from 'node:http';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { CookieStore } from '../../src/cookies.ts';
import { runInIngestContext } from '../../src/ingest/context.ts';
import {
    guardIngestLookups,
    installLookupBudget,
    lookedUpUser,
    LookupBudget,
    SKIPPED_BUDGET,
    SKIPPED_MISSING,
    SKIPPED_REPLAYED
} from '../../src/ingest/lookup-budget.ts';
import { SKIPPED_IN_TRANSACTION, WebApiShim } from '../../src/shims/webapi.ts';

let server: import('node:http').Server;
let origin: string;
let requests: string[] = [];

beforeAll(async () => {
    server = createServer((req, res) => {
        requests.push(req.url ?? '');
        const missing = req.url?.includes('usr_missing');
        res.writeHead(missing ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(missing ? '{"error":{"message":"not found","status_code":404}}' : '{"id":"usr_x"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

afterEach(() => {
    installLookupBudget(null);
    requests = [];
});

const shim = () => new WebApiShim({ cookies: new CookieStore(), userAgent: 'VRCX test' });
const get = (path: string) => ({ url: `${origin}/api/1/${path}`, method: 'GET', headers: {} });
const line = (replay: boolean) => ({ deviceId: 'd', stream: 's', n: 1, replay });

describe('lookups caused by device lines', () => {
    it('answers a replayed line’s user and profile lookups locally, without a request', async () => {
        installLookupBudget(new LookupBudget());
        const api = shim();
        const results = await runInIngestContext(line(true), () =>
            Promise.all([api.Execute(get('users/usr_a')), api.Execute(get('profile/usr_a'))])
        );
        expect(results).toEqual([
            { Item1: -1, Item2: SKIPPED_REPLAYED },
            { Item1: -1, Item2: SKIPPED_REPLAYED }
        ]);
        expect(requests).toEqual([]);
        // Outside a line, the same lookup is made.
        expect((await api.Execute(get('users/usr_a'))).Item1).toBe(200);
        expect(requests).toHaveLength(1);
    });

    it('raises no unhandled rejection for a skipped lookup the flow does not wait for', async () => {
        const unhandled: unknown[] = [];
        const listener = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', listener);
        try {
            const userRequest = {
                getUser: () => Promise.reject(new Error(SKIPPED_REPLAYED)),
                getPublicProfile: () => Promise.reject(new Error(SKIPPED_REPLAYED))
            };
            guardIngestLookups(userRequest);
            runInIngestContext(line(true), () => {
                // As upstream's player-joined handler: started and not awaited.
                void userRequest.getUser();
                void userRequest.getPublicProfile();
            });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', listener);
        }
    });

    it('bounds a live line’s lookups by the per-minute budget', async () => {
        let now = 0;
        installLookupBudget(new LookupBudget({ perMinute: 2, now: () => now }));
        const api = shim();
        const run = (id: string) => runInIngestContext(line(false), () => api.Execute(get(`users/${id}`)));
        expect((await run('usr_1')).Item1).toBe(200);
        expect((await run('usr_2')).Item1).toBe(200);
        expect(await run('usr_3')).toEqual({ Item1: -1, Item2: SKIPPED_BUDGET });
        now += 60_000;
        expect((await run('usr_3')).Item1).toBe(200);
        expect(requests).toHaveLength(3);
    });

    it('does not look up again for a day a user VRChat reported missing', async () => {
        let now = 0;
        installLookupBudget(new LookupBudget({ missingHours: 24, now: () => now }));
        const api = shim();
        const run = () => runInIngestContext(line(false), () => api.Execute(get('users/usr_missing')));
        expect((await run()).Item1).toBe(404);
        expect(await run()).toEqual({ Item1: -1, Item2: SKIPPED_MISSING });
        now += 24 * 60 * 60 * 1000;
        expect((await run()).Item1).toBe(404);
        expect(requests).toHaveLength(2);
    });

    it('sends nothing outside the VRChat API while a line’s transaction is open', async () => {
        const debug = (globalThis as any).$debug;
        (globalThis as any).$debug = { endpointDomain: `${origin}/api/1` };
        try {
            const api = shim();
            const elsewhere = { url: 'http://127.0.0.2:9/youtube/v3/videos?id=x', method: 'GET', headers: {} };
            const open = { ...line(false), inTransaction: true };
            // Awaited by upstream, it would hold every other writer on the network.
            expect(await runInIngestContext(open, () => api.Execute(elsewhere))).toEqual({
                Item1: -1,
                Item2: SKIPPED_IN_TRANSACTION
            });
            // Made ahead of the transaction, the same request inside it is answered from what was remembered.
            const ahead = { ...line(false), prefetch: true };
            const remembered = {
                url: `${origin.replace('127.0.0.1', 'localhost')}/youtube/v3/videos?id=abc`,
                method: 'GET',
                headers: {}
            };
            const fetched = await runInIngestContext(ahead, () => api.Execute(remembered));
            expect(fetched.Item1).toBe(200);
            expect(await runInIngestContext(open, () => api.Execute(remembered))).toEqual(fetched);
            expect(requests).toEqual(['/youtube/v3/videos?id=abc']);
            requests = [];
            // The VRChat requests a line makes are started without waiting, and go ahead.
            expect((await runInIngestContext(open, () => api.Execute(get('worlds/wrld_a')))).Item1).toBe(200);
            expect(requests).toEqual(['/api/1/worlds/wrld_a']);
        } finally {
            (globalThis as any).$debug = debug;
        }
    });

    it('reads which user a request looks up', () => {
        expect(lookedUpUser({ url: 'https://api.vrchat.cloud/api/1/users/usr_a', method: 'GET' })).toBe('usr_a');
        expect(lookedUpUser({ url: 'https://api.vrchat.cloud/api/1/profile/usr_a' })).toBe('usr_a');
        expect(lookedUpUser({ url: 'https://api.vrchat.cloud/api/1/users/usr_a/notes' })).toBeNull();
        expect(lookedUpUser({ url: 'https://api.vrchat.cloud/api/1/users/usr_a', method: 'PUT' })).toBeNull();
        expect(lookedUpUser({ url: 'https://api.vrchat.cloud/api/1/worlds/wrld_a' })).toBeNull();
    });
});
