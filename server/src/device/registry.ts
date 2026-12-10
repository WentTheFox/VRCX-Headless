/**
 * The server's list of desktops, in memory over the `device` rows: who they
 * are, which stream each sends on and how far the server has processed it,
 * and the game state each last reported.
 *
 * A desktop names itself with a random id kept on its own disk. Its stream is
 * one outbox with its own numbering; a new stream starts its numbers again, so
 * the server keeps only the newest stream per device and answers events on any
 * other with `restart`.
 */
import type { DeviceHelloType } from '../../../shared/protocol/device.ts';
import type { SQLiteContract } from '../db/database.ts';
import { log } from '../log.ts';
import { unseenDeviceCursor } from './cursor-query.ts';
import { forgetDevice, listDevices, putDevice, type DeviceRecord } from './store.ts';

/** The most desktops one server keeps; a new one beyond it must wait for another to be forgotten. */
export const MAX_DEVICES = 16;

/** A device row with what the server knows only while it runs. */
export type DeviceEntry = DeviceRecord & {
    /** The game state the device last reported, from a hello, a batch or a state event. */
    gameRunning: boolean;
    steamVRRunning: boolean;
    /** The device's time of the last state event it sent, as it gave it. */
    stateAt: string | null;
    /** When the session last opened or closed, by the server's clock. */
    sessionChangedAt: number | null;
    /** Whether the device's last `hello` reported its game running */
    runningAtHello: boolean;
    /** How the instance was chosen when the device's session last opened */
    seed: { rule: string; reason: string } | null;
};

export type HelloResult =
    | { ok: true; device: DeviceEntry; cursor: string; lastN: number; nextN: number }
    | { ok: false; status: 409; error: string };

function entryOf(record: DeviceRecord): DeviceEntry {
    return {
        ...record,
        gameRunning: false,
        steamVRRunning: false,
        stateAt: null,
        sessionChangedAt: null,
        runningAtHello: false,
        seed: null
    };
}

function recordOf(entry: DeviceEntry): DeviceRecord {
    const {
        gameRunning: _g,
        steamVRRunning: _s,
        stateAt: _a,
        sessionChangedAt: _c,
        runningAtHello: _h,
        seed: _seed,
        ...record
    } = entry;
    return record;
}

/** A stored time as the hello reply gives it, or null when it is not one. */
function asIsoTime(value: string | null): string | null {
    if (value === null) {
        return null;
    }
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toJSON();
}

export class DeviceRegistry {
    #sql: () => SQLiteContract;
    #now: () => number;
    #sessionMinor: string | null;
    #devices = new Map<string, DeviceEntry>();
    #loading: Promise<void> | null = null;

    /**
     * @param sql The database, read when first needed: `serve` opens it after the registry is made
     * @param options.sessionMinor The server's MAJOR.MINOR: a session stored open under another is not restored
     */
    constructor(
        sql: () => SQLiteContract,
        { now = Date.now, sessionMinor = null }: { now?: () => number; sessionMinor?: string | null } = {}
    ) {
        this.#sql = sql;
        this.#now = now;
        this.#sessionMinor = sessionMinor;
    }

    /** Reads the stored devices once; later calls wait for the same read. A failed read is tried again next time. */
    load(): Promise<void> {
        this.#loading ??= this.#read().catch((err) => {
            this.#loading = null;
            throw err;
        });
        return this.#loading;
    }

    async #read(): Promise<void> {
        for (const record of await listDevices(this.#sql())) {
            if (record.sessionOpen && record.sessionMinor !== this.#sessionMinor) {
                // Another release stored it, and may have meant something else by it: the device's next `hello`
                // and `initial` event say whether its game is running.
                log.info('Ignoring a device session stored by another server version', {
                    deviceId: record.id,
                    storedBy: record.sessionMinor
                });
                record.sessionOpen = false;
                record.sessionStartedAt = null;
            }
            this.#devices.set(record.id, entryOf(record));
        }
    }

    get(id: string): DeviceEntry | undefined {
        return this.#devices.get(id);
    }

    list(): DeviceEntry[] {
        return [...this.#devices.values()];
    }

    /** Writes a device's row as it stands now. */
    async save(device: DeviceEntry): Promise<void> {
        await putDevice(this.#sql(), recordOf(device));
    }

    /**
     * Registers a device or its new stream, and says where its replay starts.
     * The cursor is the stored one, or for a device with none the unseen-device
     * cursor; a device's new stream keeps its cursor, since that marks what the
     * server has stored, not what the stream numbered.
     */
    async hello(body: DeviceHelloType): Promise<HelloResult> {
        await this.load();
        const now = this.#now();
        let device = this.#devices.get(body.deviceId);
        if (device === undefined) {
            if (this.#devices.size >= MAX_DEVICES) {
                return {
                    ok: false,
                    status: 409,
                    error: `This server already knows ${MAX_DEVICES} desktops; forget one first`
                };
            }
            device = entryOf({
                id: body.deviceId,
                name: null,
                platform: null,
                lastContact: null,
                stream: null,
                lastN: 0,
                nextN: 1,
                cursorSecond: null,
                cursorPositions: null,
                cursorHashes: null,
                replayContext: null,
                sessionOpen: false,
                sessionMinor: null,
                sessionStartedAt: null
            });
            this.#devices.set(device.id, device);
        }
        if (device.stream !== body.stream) {
            device.stream = body.stream;
            device.lastN = 0;
            device.nextN = 1;
        }
        device.name = body.name;
        device.platform = body.platform;
        device.lastContact = now;
        device.gameRunning = body.gameRunning;
        device.steamVRRunning = body.steamVRRunning;
        device.runningAtHello = body.gameRunning;
        device.nextN = Math.max(device.nextN, device.lastN + 1);
        await this.save(device);
        const cursor = asIsoTime(device.cursorSecond) ?? (await unseenDeviceCursor(this.#sql(), now));
        return { ok: true, device, cursor, lastN: device.lastN, nextN: device.nextN };
    }

    /** Removes a device and its row. @returns Whether the server knew it */
    async forget(id: string): Promise<boolean> {
        await this.load();
        const known = this.#devices.delete(id);
        const stored = await forgetDevice(this.#sql(), id);
        return known || stored;
    }
}
