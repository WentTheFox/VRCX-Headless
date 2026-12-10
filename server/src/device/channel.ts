/**
 * The device channel's server side in one place: the registry of desktops,
 * the seat, the per-device request queue and the sink events go to, and what
 * `/api/health` shows of them.
 */
import type {
    DeviceBatchType,
    DeviceHelloReplyType,
    DeviceHelloType,
    ForgetDeviceReplyType,
    ReleaseSeatReplyType
} from '../../../shared/protocol/device.ts';
import type { SQLiteContract } from '../db/database.ts';
import { dryRunComparator, type DryRunCounts } from '../ingest/dry-run.ts';
import { DeviceRegistry } from './registry.ts';
import { Seat } from './seat.ts';
import { createStateSink, type EventSink } from './sink.ts';
import { processBatch, StreamQueue, type BatchResult } from './stream-queue.ts';

export type DeadLetterSummary = { count: number; newestError: string | null; newestAt: number | null };

export type DeviceHealth = {
    id: string;
    name: string | null;
    platform: string | null;
    lastContactAgeMs: number | null;
    stream: string | null;
    lastN: number;
    /** The time of the newest line stored from this device */
    cursor: string | null;
    /** Log file name to the byte offset after the last line stored */
    cursorPositions: Record<string, number> | null;
    session: 'open' | 'idle';
    holdsSeat: boolean;
    gameRunning: boolean;
    steamVRRunning: boolean;
    deadLetters: Record<string, DeadLetterSummary>;
    /** Why this device's events are refused, or null */
    fault: string | null;
};

export type SeatHealth = {
    holder: { id: string; name: string | null } | null;
    waiting: { id: string; name: string | null; sinceAgeMs: number }[];
};

export type DeviceChannelOptions = {
    now?: () => number;
    /** The server's MAJOR.MINOR, stored with an open session. */
    sessionMinor?: string | null;
    /** Replaces the sink that records game state only. */
    sink?: (seat: Seat) => EventSink;
};

export type DeviceChannel = ReturnType<typeof createDeviceChannel>;

/** Dead letters per device and kind, with the newest error of each. */
async function deadLetterSummary(sql: SQLiteContract): Promise<Map<string, Record<string, DeadLetterSummary>>> {
    const rows = await sql.Execute(
        'SELECT d.device_id, d.kind, COUNT(*), MAX(d.created_at), (SELECT e.error FROM device_dead_letter AS e ' +
            'WHERE e.device_id = d.device_id AND e.kind = d.kind ORDER BY e.id DESC LIMIT 1) ' +
            'FROM device_dead_letter AS d GROUP BY d.device_id, d.kind'
    );
    const byDevice = new Map<string, Record<string, DeadLetterSummary>>();
    for (const [deviceId, kind, count, newestAt, newestError] of rows) {
        const kinds = byDevice.get(deviceId) ?? {};
        kinds[kind] = { count, newestError: newestError ?? null, newestAt: newestAt ?? null };
        byDevice.set(deviceId, kinds);
    }
    return byDevice;
}

/**
 * @param sql The database, read when first needed
 */
export function createDeviceChannel(sql: () => SQLiteContract, options: DeviceChannelOptions = {}) {
    const now = options.now ?? Date.now;
    const registry = new DeviceRegistry(sql, { now });
    const seat = new Seat(registry, { now, sessionMinor: options.sessionMinor ?? null });
    const sink = options.sink?.(seat) ?? createStateSink(seat);
    const queue = new StreamQueue();

    return {
        registry,
        seat,

        async hello(
            body: DeviceHelloType
        ): Promise<{ status: 200; body: DeviceHelloReplyType } | { status: 409; body: { ok: false; error: string } }> {
            return queue.run(body.deviceId, async () => {
                const result = await registry.hello(body);
                if ('error' in result) {
                    return { status: result.status, body: { ok: false, error: result.error } };
                }
                return {
                    status: 200,
                    body: {
                        seat: seat.holder()?.id === body.deviceId,
                        cursor: result.cursor,
                        lastN: result.lastN,
                        nextN: result.nextN
                    }
                };
            });
        },

        events(batch: DeviceBatchType): Promise<BatchResult> {
            return queue.run(batch.deviceId, () => processBatch(batch, { registry, seat, sink, now }));
        },

        releaseSeat(deviceId: string): Promise<ReleaseSeatReplyType> {
            return queue.run(deviceId, async () => {
                await registry.load();
                return { released: await seat.release(deviceId) };
            });
        },

        /** Forgets a device; one that holds the seat is released first, as "release seat" does. */
        forget(deviceId: string): Promise<ForgetDeviceReplyType> {
            return queue.run(deviceId, async () => {
                await registry.load();
                await seat.release(deviceId);
                seat.forget(deviceId);
                return { forgotten: await registry.forget(deviceId) };
            });
        },

        /** The devices and the seat as `/api/health` shows them. */
        async health(): Promise<{ devices: DeviceHealth[]; seat: SeatHealth; dryRun: DryRunCounts | null }> {
            await registry.load();
            const at = now();
            const deadLetters = await deadLetterSummary(sql());
            const holder = seat.holder();
            const nameOf = (id: string) => registry.get(id)?.name ?? null;
            return {
                devices: registry.list().map((device) => ({
                    id: device.id,
                    name: device.name,
                    platform: device.platform,
                    lastContactAgeMs: device.lastContact === null ? null : at - device.lastContact,
                    stream: device.stream,
                    lastN: device.lastN,
                    cursor: device.cursorSecond,
                    cursorPositions: device.cursorPositions,
                    session: device.sessionOpen ? 'open' : 'idle',
                    holdsSeat: holder?.id === device.id,
                    gameRunning: device.gameRunning,
                    steamVRRunning: device.steamVRRunning,
                    deadLetters: deadLetters.get(device.id) ?? {},
                    fault: sink.faultOf?.(device.id) ?? null
                })),
                seat: {
                    holder: holder === null ? null : { id: holder.id, name: holder.name },
                    waiting: seat.waiting().map((place) => ({
                        id: place.id,
                        name: nameOf(place.id),
                        sinceAgeMs: at - place.since
                    }))
                },
                // Rows computed from device lines against the desktop's, while ingest is a dry run.
                dryRun: dryRunComparator() === null ? null : { ...dryRunComparator().counts }
            };
        }
    };
}
