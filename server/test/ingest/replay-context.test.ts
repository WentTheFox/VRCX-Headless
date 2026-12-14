/**
 * A pipeline frame that arrives while a device line runs with no session open
 * waits until the line is done, so the API's location never lands in the
 * device's replay context.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { heldFrameCount, holdIncomingFrames, releaseIncomingFrames } from '../../src/globals.ts';
import { emptyReplayContext, fromLastLocation, toLastLocation } from '../../src/ingest/replay-context.ts';
import { FILE, ingestWorld, line } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;
const Native = globalThis.WebSocket;

afterEach(async () => {
    globalThis.WebSocket = Native;
    await world?.close();
    world = null;
});

/** A socket like undici's: `onmessage` is an accessor, and `deliver` plays a frame arriving. */
class FakeNative extends EventTarget {
    #handler: ((event: MessageEvent) => unknown) | null = null;
    constructor(_url: string, _options?: unknown) {
        super();
    }
    get onmessage() {
        return this.#handler;
    }
    set onmessage(handler: ((event: MessageEvent) => unknown) | null) {
        this.#handler = handler;
    }
    deliver(data: string) {
        this.#handler?.(new MessageEvent('message', { data }));
    }
}

async function pipelineSocket() {
    const { installWebSocketUserAgentPolyfill } = await import('../../src/globals.ts');
    globalThis.WebSocket = FakeNative as any;
    installWebSocketUserAgentPolyfill();
    return new globalThis.WebSocket('wss://pipeline') as any;
}

describe('replay context', () => {
    it('holds a user-location frame during an idle replay line, and applies it after', async () => {
        const socket = await pipelineSocket();
        const T = '2026-12-10T10:00:00.000Z';
        const handled: string[] = [];
        world = await ingestWorld({ holdFrames: holdIncomingFrames, releaseFrames: releaseIncomingFrames });
        const store = world.locationStore;
        // Upstream's location flow for a user-location frame writes the shared location.
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage
        socket.onmessage = (event: MessageEvent) => {
            handled.push(event.data);
            store.setLastLocation({ ...store.lastLocation, location: JSON.parse(event.data).location, date: 1 });
        };
        await world.send([line(T, 'location', 'wrld_a:1', 'World A')]);

        // The frame arrives in the middle of the next line.
        const duringLine: { handled: number; held: number }[] = [];
        world.settings.during = async (gameLog) => {
            if (gameLog.type !== 'player-joined') {
                return;
            }
            socket.deliver(JSON.stringify({ location: 'wrld_api:2' }));
            await new Promise((resolve) => setTimeout(resolve, 10));
            duringLine.push({ handled: handled.length, held: heldFrameCount() });
        };
        await world.send([line(T, 'player-joined', 'Player 1', 'usr_1')]);

        expect(duringLine).toEqual([{ handled: 0, held: 1 }]);
        expect(handled).toHaveLength(1);
        expect(heldFrameCount()).toBe(0);
        expect(store.lastLocation.location).toBe('wrld_api:2');
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.replayContext).toMatchObject({ location: 'wrld_a:1', players: [{ userId: 'usr_1' }] });
        expect(world.calls.at(-1)).toMatchObject({ location: 'wrld_a:1' });
    });

    it('delivers frames at once when nothing holds them', async () => {
        const socket = await pipelineSocket();
        const seen: string[] = [];
        // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage
        socket.onmessage = (event: MessageEvent) => seen.push(event.data);
        holdIncomingFrames();
        socket.deliver('one');
        socket.deliver('two');
        expect(seen).toEqual([]);
        releaseIncomingFrames();
        socket.deliver('three');
        expect(seen).toEqual(['one', 'two', 'three']);
    });
});

describe('stored context', () => {
    it('round-trips the location, players and friends, and clears to the empty context', () => {
        const context = {
            location: 'wrld_a:1',
            name: 'World A',
            date: 5,
            file: FILE,
            players: [{ displayName: 'P', userId: 'usr_1', joinTime: 3, lastAvatar: '' }],
            friends: ['usr_1']
        };
        const installed = toLastLocation(context);
        expect(installed.friendList.has('usr_1')).toBe(true);
        expect(fromLastLocation(installed, FILE)).toEqual(context);
        expect(toLastLocation(emptyReplayContext())).toMatchObject({ location: '', playerList: new Map() });
    });
});
