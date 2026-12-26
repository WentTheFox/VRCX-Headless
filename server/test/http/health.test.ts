/**
 * `GET /api/health` through a real listening server: who may read it, what
 * it reports, and that its figures move with what they measure.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { PROTOCOL } from '../../../shared/protocol/version.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';
import { addDeadLetter } from '../../src/device/store.ts';
import { setServerTotp } from '../../src/http-auth.ts';
import { EventLoopDelay } from '../../src/http/health.ts';
import { createHttpServer } from '../../src/http-server.ts';
import { createSyncHub } from '../../src/sync/hub.ts';
import { stateChannel } from '../device/fixtures.ts';
import { generateTotpCode, generateTotpSecret } from '../../src/totp.ts';

describe('/api/health', () => {
    let dir: string;
    let handle: any;
    let server: import('node:http').Server;
    let closeSockets: (force?: boolean) => void;
    let origin: string;
    let token: string;
    const hub = createSyncHub({ serverVersion: '20261114.10', randomEpoch: () => 'epoch-1' });

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-health-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        // The game-log tables a desktop's hello reads.
        await migrate(handle);
        const secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        ({ server, closeSockets } = await createHttpServer(handle, {
            publicOrigin: null,
            syncHub: hub,
            accountReady: () => true,
            signedIn: () => false,
            serverVersion: '20261114.10',
            deviceChannel: stateChannel(() => handle.sql, { sessionMinor: '20261114.10' })
        }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        const response = await fetch(`${origin}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(secret) })
        });
        token = (await response.json()).token;
    });

    afterEach(async () => {
        closeSockets(true);
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    async function health(): Promise<any> {
        const response = await fetch(`${origin}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
        expect(response.status).toBe(200);
        return (await response.json()).result;
    }

    it('answers 401 without a session', async () => {
        expect((await fetch(`${origin}/api/health`)).status).toBe(401);
        const forged = await fetch(`${origin}/api/health`, { headers: { Authorization: 'Bearer nope' } });
        expect(forged.status).toBe(401);
    });

    it('reports every field, typed', async () => {
        const result = await health();
        expect(result).toMatchObject({
            protocol: PROTOCOL,
            serverVersion: '20261114.10',
            eventLoop: { p50Ms: expect.any(Number), p99Ms: expect.any(Number), maxMs: expect.any(Number) },
            sync: {
                clients: expect.any(Array),
                replay: { lastSeq: expect.any(Number), bytes: expect.any(Number) },
                resumesRefusedForSize: expect.any(Number)
            },
            requestsInFlight: 0,
            vrchat: { signedIn: false, lastPipelineFrameAgeMs: null },
            devices: [],
            seat: { holder: null, waiting: [] },
            warnings: [],
            memory: { rss: expect.any(Number), heapUsed: expect.any(Number), heapTotal: expect.any(Number) }
        });
        expect(result.memory.rss).toBeGreaterThan(0);
        // The database runs on the main thread here, so there is no gateway to describe.
        expect(result).toHaveProperty('database');
    });

    it('lists the stored settings an operator should act on', async () => {
        await handle.configRepository.setBool('enablePrimaryPassword', true);
        try {
            expect((await health()).warnings).toEqual([expect.stringContaining('enablePrimaryPassword')]);
        } finally {
            await handle.configRepository.setBool('enablePrimaryPassword', false);
        }
    });

    it('shows the event loop blocked for 100 ms', async () => {
        // Give the monitor a sample on each side of the block.
        await new Promise((resolve) => setTimeout(resolve, 30));
        const until = Date.now() + 100;
        while (Date.now() < until) {
            // Holds the event loop.
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect((await health()).eventLoop.maxMs).toBeGreaterThanOrEqual(90);
    });

    it('lists a desktop once it says hello, with its dead letters per kind', async () => {
        const deviceId = '5f0c3a2e-1b2c-4d3e-8f4a-1234567890ab';
        const response = await fetch(`${origin}/api/device/hello`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                deviceId,
                name: 'Desk',
                platform: 'windows',
                stream: 's1',
                gameRunning: true,
                steamVRRunning: false
            })
        });
        expect(response.status).toBe(200);
        await addDeadLetter(handle.sql, { deviceId, stream: 's1', n: 1, line: [], kind: 'threw', error: 'first' }, 1);
        await addDeadLetter(handle.sql, { deviceId, stream: 's1', n: 2, line: [], kind: 'threw', error: 'second' }, 2);
        const result = await health();
        expect(result.devices).toEqual([
            {
                id: deviceId,
                name: 'Desk',
                platform: 'windows',
                lastContactAgeMs: expect.any(Number),
                stream: 's1',
                lastN: 0,
                cursor: null,
                session: 'idle',
                seed: null,
                holdsSeat: false,
                gameRunning: true,
                steamVRRunning: false,
                deadLetters: { threw: { count: 2, newestError: 'second', newestAt: 2 } },
                fault: null
            }
        ]);
        expect(result.seat).toEqual({ holder: null, waiting: [] });
    });

    it('lists a sync client once it connects', async () => {
        const socket = new WebSocket(
            `${origin.replace('http', 'ws')}/api/sync?protocol=${PROTOCOL}&client=health-client-1`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        await new Promise((resolve, reject) => {
            socket.once('message', resolve);
            socket.once('error', reject);
        });
        try {
            hub.publish({ t: 'vrc', raw: '{}' });
            const result = await health();
            expect(result.sync.clients).toEqual([
                {
                    clientId: 'health-client-1',
                    session: expect.stringMatching(/^.{1,8}$/),
                    bufferedAmount: expect.any(Number),
                    lastPongAgeMs: null
                }
            ]);
            expect(result.sync.replay.lastSeq).toBeGreaterThanOrEqual(1);
            expect(result.sync.replay.firstSeq).toBeGreaterThanOrEqual(1);
        } finally {
            socket.terminate();
        }
    });
});

describe('the event-loop figures for the log', () => {
    /** A histogram whose maximum the test sets, in milliseconds. */
    function fakeHistogram() {
        const state = { maxMs: 0 };
        const histogram = {
            enable: () => true,
            disable: () => true,
            reset: () => {
                state.maxMs = 0;
            },
            get count() {
                return state.maxMs > 0 ? 1 : 0;
            },
            get max() {
                return state.maxMs * 1e6;
            },
            percentile: () => state.maxMs * 1e6
        };
        return { state, histogram };
    }

    function started() {
        const fake = fakeHistogram();
        const loop = new EventLoopDelay({ createHistogram: () => fake.histogram });
        loop.start();
        return { loop, state: fake.state };
    }

    it('logs a block the minute reset cleared before the log asked', () => {
        const { loop, state } = started();
        state.maxMs = 250;
        loop.reset();
        expect(loop.figures().maxMs).toBe(0);
        expect(loop.takeMaxSinceLastLog()).toBe(250);
        loop.stop();
    });

    it('logs each block once, and a later, smaller one after a reset', () => {
        const { loop, state } = started();
        state.maxMs = 250;
        expect(loop.takeMaxSinceLastLog()).toBe(250);
        // Still in the histogram, but already logged.
        loop.reset();
        expect(loop.takeMaxSinceLastLog()).toBe(0);
        state.maxMs = 40;
        expect(loop.takeMaxSinceLastLog()).toBe(40);
        loop.reset();
        state.maxMs = 30;
        loop.reset();
        state.maxMs = 20;
        expect(loop.takeMaxSinceLastLog()).toBe(30);
        loop.stop();
    });

    it('logs a larger block that lands in the same minute after the log asked', () => {
        const { loop, state } = started();
        state.maxMs = 50;
        expect(loop.takeMaxSinceLastLog()).toBe(50);
        state.maxMs = 120;
        loop.reset();
        expect(loop.takeMaxSinceLastLog()).toBe(120);
        loop.stop();
    });
});
