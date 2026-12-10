/**
 * The server half of the resume property: whatever is published and wherever
 * a client drops, a client that reconnects with its epoch and last seq
 * receives exactly the messages it missed, once each and in order, or is
 * told it cannot resume (`resumed: false`). Random cases from a seeded
 * generator, so a failure reproduces from its seed.
 */
import { describe, expect, it } from 'vitest';

import { createSyncHub } from '../../src/sync/hub.ts';
import { FakeSocket } from './fake-socket.ts';

/** Mulberry32: small, seeded and good enough to vary test values. */
function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const SEEDS = Array.from({ length: 200 }, (_, i) => i + 1);
const TYPES = ['vrc', 'observed', 'config', 'changed', 'resync'];

describe('resume property', () => {
    it.each(SEEDS)('seed %i: a resumed client receives exactly the missing seqs', (seed) => {
        const next = random(seed);
        let now = 0;
        const hub = createSyncHub({
            now: () => now,
            randomEpoch: () => 'epoch',
            serverVersion: '20261114.10',
            limits: {
                buffer: { maxCount: 1 + Math.floor(next() * 40), maxAgeMs: 1000 },
                maxResumeBytes: 200 + Math.floor(next() * 2000)
            }
        });
        const first = new FakeSocket();
        hub.connect(first, { client: 'client-aaaa' });
        const total = Math.floor(next() * 60);
        const dropAt = Math.floor(next() * (total + 1));
        let socket = first;
        let received: number[] = [];
        for (let i = 0; i < total; i++) {
            if (i === dropAt) {
                received = socket
                    .frames()
                    .filter((f) => typeof f.seq === 'number' && f.t !== 'hello' && f.t !== 'hb')
                    .map((f) => f.seq);
                socket.close(1006);
            }
            now += Math.floor(next() * 50);
            const t = TYPES[Math.floor(next() * TYPES.length)];
            hub.publish(t === 'resync' ? { t, reason: 'pipeline' } : { t, raw: 'x'.repeat(Math.floor(next() * 80)) });
        }
        if (dropAt >= total) {
            received = socket
                .frames()
                .filter((f) => typeof f.seq === 'number' && f.t !== 'hello' && f.t !== 'hb')
                .map((f) => f.seq);
            socket.close(1006);
        }
        now += Math.floor(next() * 400);
        const after = received.length ? received.at(-1) : 0;
        socket = new FakeSocket();
        hub.connect(socket, { client: 'client-aaaa', epoch: 'epoch', after });
        const frames = socket.frames();
        const hello = frames[0];
        expect(hello.t).toBe('hello');
        if (!hello.resumed) {
            return;
        }
        const replayed = frames.slice(1).map((f) => f.seq);
        const expected = Array.from({ length: hello.seq - after }, (_, i) => after + i + 1);
        expect(replayed).toEqual(expected);
    });

    it('resumes at least some cases, so the property is not vacuous', () => {
        let resumed = 0;
        for (const seed of SEEDS) {
            const hub = createSyncHub({ randomEpoch: () => 'e', limits: { buffer: { maxCount: 10 } } });
            const count = seed % 15;
            for (let i = 0; i < count; i++) hub.publish({ t: 'vrc', raw: '' });
            const socket = new FakeSocket();
            hub.connect(socket, { client: 'client-aaaa', epoch: 'e', after: Math.max(0, count - 5) });
            if (socket.frames()[0].resumed) resumed += 1;
        }
        expect(resumed).toBeGreaterThan(SEEDS.length / 2);
    });
});
