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
import { log } from '../log.ts';
import { DeviceRegistry, type DeviceEntry } from './registry.ts';
import { Seat } from './seat.ts';
import { pruneDeviceTables } from './store.ts';
import { Sessions, type SessionClose, type SessionState } from './session.ts';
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
    session: SessionState;
    /** How the instance was chosen when the session last opened */
    seed: { rule: string; reason: string } | null;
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
    sink?: (sessions: Sessions) => EventSink;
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
    const sessionMinor = options.sessionMinor ?? null;
    const registry = new DeviceRegistry(sql, { now, sessionMinor });
    const seat = new Seat(registry, { now, sessionMinor });
    const sessions = new Sessions(seat, { now });
    const sink = options.sink?.(sessions) ?? createStateSink(sessions);
    const queue = new StreamQueue();
    let holds = 0;

    return {
        registry,
        seat,
        sessions,

        /**
         * Refuses device requests until `until` settles: after a restart, the
         * instance of a session left open is rebuilt before any line is processed.
         */
        holdUntil(until: Promise<unknown>) {
            holds++;
            const release = () => {
                holds--;
            };
            until.then(release, release);
        },

        /** Runs `fn` in a device's turn, after any request of its in progress. */
        inTurn<T>(deviceId: string, fn: () => Promise<T>): Promise<T> {
            return queue.run(deviceId, fn);
        },

        /** Whether device requests are refused for now, to be asked again shortly. */
        held(): boolean {
            return holds > 0;
        },

        /**
         * Closes a device's session in the device's turn, so it never lands in
         * the middle of a batch, if `stillApplies` holds once the turn comes.
         */
        closeSession(
            deviceId: string,
            close: SessionClose,
            stillApplies: (device: DeviceEntry) => boolean = () => true
        ): Promise<boolean> {
            return queue.run(deviceId, async () => {
                const device = registry.get(deviceId);
                if (device === undefined || !stillApplies(device) || !(await sessions.close(device, close))) {
                    return false;
                }
                // The game-running state the device last said hello with is what the rule overruled: the keep-alive
                // backstop must not reopen the session on it. The device's next hello and `initial` event can.
                device.runningAtHello = false;
                return true;
            });
        },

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
                const device = registry.get(deviceId);
                const released = await sessions.release(device);
                if (released && device !== undefined) {
                    // As for a close rule: the keep-alive backstop must not take the seat straight back.
                    device.runningAtHello = false;
                }
                return { released };
            });
        },

        /**
         * Forgets a device; one that holds the seat is released first, as "release seat" does. The API world joins
         * kept only because its replay could still reach them are dropped now, not at the next hourly prune.
         */
        forget(deviceId: string): Promise<ForgetDeviceReplyType> {
            return queue.run(deviceId, async () => {
                await registry.load();
                await sessions.release(registry.get(deviceId), 'device forgotten');
                seat.forget(deviceId);
                const forgotten = await registry.forget(deviceId);
                await pruneDeviceTables(sql(), now()).catch((err) =>
                    log.warn('Could not prune the device tables', {
                        message: err instanceof Error ? err.message : String(err)
                    })
                );
                return { forgotten };
            });
        },

        /** The devices and the seat as `/api/health` shows them. */
        async health(): Promise<{ devices: DeviceHealth[]; seat: SeatHealth }> {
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
                    session: sessions.stateOf(device),
                    seed: device.seed,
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
                }
            };
        }
    };
}
