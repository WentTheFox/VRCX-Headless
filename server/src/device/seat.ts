/**
 * The game seat: one account plays one game at a time, so the server follows
 * one desktop's session at a time. The device whose session is open holds the
 * seat. While it does, every other device's events are refused with `wait`;
 * they stay in that device's outbox and it asks again. Once no session is
 * open, waiting devices are served in the order they first asked.
 *
 * The seat is the registry's flag only: it decides who is served. What an
 * open or closed session does to upstream's game state is `session.ts`'s.
 */
import { log } from '../log.ts';
import type { DeviceEntry, DeviceRegistry } from './registry.ts';

/** How many devices keep a place in the queue; others are told to wait without one and keep asking. */
export const WAIT_QUEUE_PLACES = 8;

/**
 * A waiting device asks again every 30 seconds. One that has not asked for this
 * long has gone away, and loses its place rather than hold up the devices behind it.
 */
export const WAIT_PLACE_TIMEOUT_MS = 2 * 60 * 1000;

type Place = { id: string; firstAskedAt: number; lastAskedAt: number };

export class Seat {
    #registry: DeviceRegistry;
    #now: () => number;
    #sessionMinor: string | null;
    #queue: Place[] = [];

    /**
     * @param options.sessionMinor The server's MAJOR.MINOR, stored with an open session
     */
    constructor(
        registry: DeviceRegistry,
        { now = Date.now, sessionMinor = null }: { now?: () => number; sessionMinor?: string | null } = {}
    ) {
        this.#registry = registry;
        this.#now = now;
        this.#sessionMinor = sessionMinor;
    }

    /** The device whose session is open, if any. */
    holder(): DeviceEntry | null {
        return this.#registry.list().find((device) => device.sessionOpen) ?? null;
    }

    /** The devices waiting for the seat, first in line first, with when each first asked. */
    waiting(): { id: string; since: number }[] {
        this.#expire();
        return this.#queue.map((place) => ({ id: place.id, since: place.firstAskedAt }));
    }

    /**
     * Whether a device's events may be processed now. A device that may not is
     * given a place in the queue, or keeps the one it has.
     */
    admit(deviceId: string): 'go' | 'wait' {
        this.#expire();
        const holder = this.holder();
        if (holder !== null) {
            if (holder.id === deviceId) {
                return 'go';
            }
            this.#ask(deviceId);
            return 'wait';
        }
        const first = this.#queue[0];
        if (first === undefined) {
            return 'go';
        }
        if (first.id === deviceId) {
            this.#queue.shift();
            return 'go';
        }
        this.#ask(deviceId);
        return 'wait';
    }

    /**
     * Opens a device's session, if the seat is free. A device that finds
     * another holding the seat gets a place in the queue, as one refused at
     * admission does.
     *
     * The caller saves the record once the session's game has opened too: saved
     * here, a server killed before the game opened would restore the session at
     * boot without the game ever opening, and the resent event would find it
     * open already.
     *
     * @param startedAt When the game started, by the device's clock; the server's time when not given
     */
    async open(device: DeviceEntry, startedAt?: string): Promise<boolean> {
        const holder = this.holder();
        if (holder !== null) {
            if (holder.id !== device.id) {
                this.#ask(device.id);
            }
            return holder.id === device.id;
        }
        device.sessionOpen = true;
        device.sessionMinor = this.#sessionMinor;
        device.sessionStartedAt = startedAt ?? new Date(this.#now()).toJSON();
        this.#leaveQueue(device.id);
        log.info('Device session opened', { deviceId: device.id, name: device.name });
        return true;
    }

    /** Closes a device's session, if it has one. The caller saves the record once the game has closed, as for `open`. */
    async close(device: DeviceEntry, why: string): Promise<boolean> {
        if (!device.sessionOpen) {
            return false;
        }
        device.sessionOpen = false;
        log.info('Device session closed', { deviceId: device.id, name: device.name, why });
        return true;
    }

    /** Takes a forgotten device out of the queue. */
    forget(deviceId: string) {
        this.#leaveQueue(deviceId);
    }

    #ask(deviceId: string) {
        const now = this.#now();
        const place = this.#queue.find((entry) => entry.id === deviceId);
        if (place !== undefined) {
            place.lastAskedAt = now;
        } else if (this.#queue.length < WAIT_QUEUE_PLACES) {
            this.#queue.push({ id: deviceId, firstAskedAt: now, lastAskedAt: now });
        }
    }

    #leaveQueue(deviceId: string) {
        this.#queue = this.#queue.filter((place) => place.id !== deviceId);
    }

    #expire() {
        const since = this.#now() - WAIT_PLACE_TIMEOUT_MS;
        this.#queue = this.#queue.filter((place) => place.lastAskedAt >= since);
    }
}
