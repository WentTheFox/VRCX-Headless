/**
 * The retry property: whichever attempts' replies are lost, a scripted
 * server that answers a repeated request id from its record applies each
 * write once. Seeded, so a failure reproduces.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import type { RpcTransportResult } from '../../../shared/link/transport.ts';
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

describe('link retry property', () => {
    it.each(Array.from({ length: 100 }, (_, i) => i + 1))('seed %i', async (seed) => {
        const next = random(seed);
        const applied = new Map<string, number>();
        const record = new Map<string, string>();
        const transport = new FakeTransport();
        transport.rpc = async (body: string, headers: Record<string, string>): Promise<RpcTransportResult> => {
            const roll = next();
            if (roll < 0.15) {
                // Refused before it was sent.
                return { kind: 'refused' };
            }
            const id = headers['X-Vrcx-Request'];
            let reply = record.get(id);
            if (reply === undefined) {
                const note = JSON.parse(body).args[0];
                applied.set(note, (applied.get(note) ?? 0) + 1);
                reply = JSON.stringify({ ok: true, result: note });
                record.set(id, reply);
            }
            // Applied, and its reply lost on the way back.
            return roll < 0.6 ? { kind: 'unknown', error: 'reply lost' } : { kind: 'reply', status: 200, body: reply };
        };
        const link = createLink({ transport, actions: fakeActions(), clientId: 'client-aaaa', log: quietLog });
        const notes = Array.from({ length: 5 }, (_, i) => `note ${seed}.${i}`);
        const results = notes.map((note) =>
            link.rpc('db', 'addFriendLogHistory', [note]).then(
                (value) => ({ value }),
                (error: Error) => ({ error })
            )
        );
        await vi.advanceTimersByTimeAsync(70_000);
        const settled = (await Promise.all(results)).map((result, i) =>
            Object.assign(result, { note: notes[i], times: applied.get(notes[i]) ?? 0 })
        );
        // A call that resolved applied its write once and got its own reply; one that gave up applied it at most once.
        const resolved = settled.filter((r) => 'value' in r);
        expect(resolved.map((r) => [r.value, r.times])).toEqual(resolved.map((r) => [r.note, 1]));
        expect(settled.every((r) => r.times <= 1)).toBe(true);
    });
});
