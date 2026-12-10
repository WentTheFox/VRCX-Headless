/**
 * The link's half of the resume property: whatever the server replays and
 * wherever the connection drops, the actions see every `seq` once, in order.
 * The fake hub serves a correct replay or refuses (as the real one may);
 * the link must neither skip nor repeat, and a resync's reload stands for
 * the frames it holds back. Seeded, so a failure reproduces.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { fakeActions, FakeTransport, quietLog } from './fakes.ts';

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

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

describe('link resume property', () => {
    it.each(Array.from({ length: 100 }, (_, i) => i + 1))('seed %i', async (seed) => {
        const next = random(seed);
        const transport = new FakeTransport();
        const applied: number[] = [];
        // A resync's reload reads the state every frame so far describes: it stands for them all.
        const coverUpTo = (seq: number) => {
            for (let covered = (applied.at(-1) ?? 0) + 1; covered <= seq; covered++) applied.push(covered);
        };
        const actions = fakeActions({
            applyVrcFrame: (raw) => applied.push(Number(raw)),
            isSignedIn: () => true,
            reloadCurrentUser: async () => coverUpTo(link.lastSeq)
        });
        const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog, random: next });
        await link.start();
        // The server's whole history, which a refused resume skips past (a catch-up covers it).
        let published = 0;
        let resumedFrom = 0;
        transport.hello({ seq: 0 });
        for (let round = 0; round < 8; round++) {
            const burst = Math.floor(next() * 10);
            const dropAt = Math.floor(next() * (burst + 1));
            for (let i = 0; i < burst; i++) {
                published += 1;
                if (i < dropAt) {
                    // Sometimes a duplicate arrives, as after a replay overlapping live traffic.
                    transport.send({ t: 'vrc', seq: published, raw: String(published) });
                    if (next() < 0.1) transport.send({ t: 'vrc', seq: published, raw: String(published) });
                }
            }
            transport.closeFromServer(1006);
            await vi.advanceTimersByTimeAsync(20_000);
            const after = Number(transport.lastQuery.get('after'));
            if (next() < 0.7) {
                transport.hello({ seq: published, resumed: true });
                for (let seq = after + 1; seq <= published; seq++) {
                    transport.send({ t: 'vrc', seq, raw: String(seq) });
                }
            } else {
                transport.hello({ seq: published, resumed: false });
                resumedFrom = published;
            }
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(applied).toEqual(Array.from({ length: published }, (_, i) => i + 1));
        expect(resumedFrom).toBeLessThanOrEqual(published);
    });
});
