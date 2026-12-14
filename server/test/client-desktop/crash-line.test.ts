/**
 * The crash-relaunch row: in headless mode the desktop's database shim turns
 * upstream's write of it into one kept line of the device outbox, and sends
 * no RPC; the server stores the line as any other, once. The row upstream
 * writes for a real `event` line of the log is not sent again: the reader
 * copied that line already.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    rpcCall: vi.fn(async () => 'sent'),
    append: vi.fn(async () => {}),
    copied: new Set<string>(),
    channel: null as null | {
        sender: { append: (...args: unknown[]) => Promise<void> };
        reader: { copiedEvent: (at: string, text: string) => boolean };
    }
}));
vi.mock('../../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall: mocks.rpcCall, clientId: 'client-test' }));
vi.mock('../../../client-desktop/device/reader.ts', () => ({
    currentDeviceChannel: () => (mocks.channel ? Promise.resolve(mocks.channel) : null)
}));

const { database } = await import('../../../client-desktop/shims/database.ts');
const { eventLine, forwardEventLine } = await import('../../../client-desktop/device/forward-line.ts');
const { FILE, ingestWorld, line } = await import('../ingest/fixtures.ts');

const TEXT = 'VRChat crashed, attempting to rejoin last instance';
const AT = '2026-12-10T10:00:00.000Z';

beforeEach(() => {
    mocks.rpcCall.mockClear();
    mocks.append.mockClear();
    mocks.copied.clear();
    mocks.channel = {
        sender: { append: mocks.append },
        reader: { copiedEvent: (at, text) => mocks.copied.has(`${at} ${text}`) }
    };
});

describe('the desktop shim', () => {
    afterEach(() => vi.restoreAllMocks());

    it('turns the crash-relaunch write into one kept outbox line, answers it empty and calls no RPC', async () => {
        expect(await database.addGamelogEventToDatabase({ created_at: AT, type: 'Event', data: TEXT })).toBeUndefined();
        expect(mocks.append).toHaveBeenCalledTimes(1);
        expect(mocks.append).toHaveBeenCalledWith(
            { kind: 'log', replay: false, item: ['', AT, 'event', TEXT] },
            { keep: true }
        );
        expect(mocks.rpcCall).not.toHaveBeenCalled();
    });

    it('sends nothing for the row of an event line the reader already copied to the outbox', async () => {
        mocks.copied.add(`${AT} Some world event`);
        expect(await database.addGamelogEventToDatabase({ created_at: AT, data: 'Some world event' })).toBeUndefined();
        expect(mocks.append).not.toHaveBeenCalled();
        expect(mocks.rpcCall).not.toHaveBeenCalled();
    });

    it('answers empty without throwing when the device channel is not running or cannot store the line', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        mocks.channel = null;
        expect(await database.addGamelogEventToDatabase({ created_at: AT, data: TEXT })).toBeUndefined();
        expect(warn).toHaveBeenCalled();
        mocks.channel = {
            sender: { append: async () => Promise.reject(new Error('disk full')) },
            reader: { copiedEvent: () => false }
        };
        expect(await database.addGamelogEventToDatabase({ created_at: AT, data: TEXT })).toBeUndefined();
        expect(error).toHaveBeenCalled();
        expect(mocks.rpcCall).not.toHaveBeenCalled();
    });

    it('sends nothing for an entry with no time or text', async () => {
        const log = vi.fn();
        expect(eventLine({ data: TEXT })).toBeNull();
        expect(await forwardEventLine({ created_at: AT }, Promise.resolve(mocks.channel as any), log)).toBe(false);
        expect(log).toHaveBeenCalled();
        expect(mocks.append).not.toHaveBeenCalled();
    });
});

describe('the server', () => {
    let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;

    afterEach(async () => {
        await world?.close();
        world = null;
    });

    it('stores the forwarded line once, beside the real line of the same event', async () => {
        world = await ingestWorld();
        const reply = await world.send([
            line(AT, 'event', TEXT),
            { kind: 'log', replay: false, item: ['', AT, 'event', TEXT] } as any
        ]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(await world.rows('gamelog_event')).toBe(1);
        // A line with no file keeps the device's file: it does not end the play as a new log file would.
        expect(world.channel.registry.get(world.device.deviceId).replayContext?.file).toBe(FILE);
    });
});
