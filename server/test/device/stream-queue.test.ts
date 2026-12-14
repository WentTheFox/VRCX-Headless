/**
 * One request at a time per device, and how a batch's numbers meet the
 * stream's `lastN`: an overlap is a retry, a gap or an unknown stream is a
 * restart, and numbers that do not follow one another are refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DeviceEntry } from '../../src/device/registry.ts';
import type { EventSink } from '../../src/device/sink.ts';
import { StreamQueue } from '../../src/device/stream-queue.ts';
import { batch, hello, logEvent, scratchChannel } from './fixtures.ts';

describe('StreamQueue', () => {
    it('runs one call at a time per key, and the next after a failure', async () => {
        const queue = new StreamQueue();
        const order: string[] = [];
        let release: () => void;
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        const first = queue.run('a', async () => {
            order.push('first start');
            await held;
            order.push('first end');
            throw new Error('boom');
        });
        const second = queue.run('a', async () => {
            order.push('second');
            return 2;
        });
        const other = queue.run('b', async () => {
            order.push('other key');
        });
        await other;
        expect(order).toEqual(['first start', 'other key']);
        release();
        await expect(first).rejects.toThrow('boom');
        expect(await second).toBe(2);
        expect(order).toEqual(['first start', 'other key', 'first end', 'second']);
    });
});

describe('a batch against the stream', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;
    const seen: number[] = [];
    let gate: Promise<void> | null = null;
    const sink: EventSink = {
        async handle(_device: DeviceEntry, event) {
            await gate;
            seen.push(event.n);
            return 'done';
        },
        keepAlive: async () => {},
        faultOf: () => null
    };

    beforeEach(async () => {
        seen.length = 0;
        gate = null;
        scratch = await scratchChannel({ sink: () => sink });
    });

    afterEach(async () => {
        await scratch.close();
    });

    it('processes a batch that follows on, and acknowledges it', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        const reply = await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]));
        expect(reply).toEqual({ status: 200, body: { acked: 2 } });
        expect(seen).toEqual([1, 2]);
    });

    // Each event's place is saved once, before the next runs. Passing proves a batch writes the device's record once
    // per event and no more, the last event's save included; an overlap that processes nothing still saves the contact.
    it('saves the record once per event processed, and once for a batch that processes none', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        const save = vi.spyOn(scratch.channel.registry, 'save');
        await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2), logEvent(3)]));
        expect(save).toHaveBeenCalledTimes(3);
        save.mockClear();
        await scratch.channel.events(batch(device, 2, [logEvent(2), logEvent(3)]));
        expect(save).toHaveBeenCalledTimes(1);
    });

    it('acknowledges an overlap with the processed prefix skipped, not with restart', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2), logEvent(3)]));
        const reply = await scratch.channel.events(batch(device, 2, [logEvent(2), logEvent(3), logEvent(4)]));
        expect(reply.body).toEqual({ acked: 4 });
        expect(seen).toEqual([1, 2, 3, 4]);
    });

    it('answers restart for a gap', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        const reply = await scratch.channel.events(batch(device, 3, [logEvent(3)]));
        expect(reply.body).toEqual({ restart: true });
        expect(seen).toEqual([]);
    });

    it('answers restart for a stream or a device it does not know', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        expect((await scratch.channel.events(batch({ ...device, stream: 'other' }, 1, [logEvent(1)]))).body).toEqual({
            restart: true
        });
        expect((await scratch.channel.events(batch(hello(), 1, [logEvent(1)]))).body).toEqual({ restart: true });
        expect(seen).toEqual([]);
    });

    it('refuses numbers that do not follow one another, naming the event', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        const reply = await scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(3)]));
        expect(reply).toEqual({
            status: 400,
            body: {
                ok: false,
                error: 'Event 1 is numbered 3, not 2',
                index: 1,
                reason: 'misnumbered'
            }
        });
        expect(seen).toEqual([]);
    });

    it('makes a batch that arrives while the stream is busy wait, then answer from the new lastN', async () => {
        const device = hello();
        await scratch.channel.hello(device);
        let release: () => void;
        gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const first = scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]));
        // The same request again, as a retry after a timeout, and a hello behind it.
        const retry = scratch.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]));
        const again = scratch.channel.hello(device);
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(seen).toEqual([]);
        release();
        expect((await first).body).toEqual({ acked: 2 });
        expect((await retry).body).toEqual({ acked: 2 });
        expect((await again).body).toMatchObject({ lastN: 2, nextN: 3 });
        expect(seen).toEqual([1, 2]);
    });

    it('keeps what was processed when a later event fails, returns a structured 500, and never gives out a number it was sent', async () => {
        const device = hello();
        const failing = await scratchChannel({
            sink: () => ({
                async handle(_device, event) {
                    if (event.n === 2) {
                        throw new Error('line failed');
                    }
                    return 'done';
                },
                keepAlive: async () => {},
                faultOf: () => null
            })
        });
        try {
            await failing.channel.hello(device);
            expect(await failing.channel.events(batch(device, 1, [logEvent(1), logEvent(2)]))).toEqual({
                status: 500,
                body: { ok: false, error: 'line failed', acked: 1 }
            });
            expect((await failing.channel.hello(device)).body).toMatchObject({ lastN: 1, nextN: 3 });
        } finally {
            await failing.close();
        }
    });
});
