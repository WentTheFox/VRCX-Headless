/**
 * A device's game session as the server follows it: Idle, Running or
 * Detached. The server cannot see the game, so it goes by what the device
 * reports, and stores whether a session is open so a restart keeps it.
 *
 * - **Opens** on a `state` event reporting the game running: the `initial` one the reader sends after every successful
 *   `hello`, or a change. A `hello` reporting the game running does not open one by itself, since the lines before the
 *   `initial` event belong to the replay. As a backstop for a reader that sent no `initial` event, an idle session also
 *   opens at a keep-alive (an empty batch, sent only once the device has caught up) reporting the game running after a
 *   `hello` that reported it too. That open is stamped with the server's time; nothing else carries one.
 * - **Detaches** after 60 s without contact from the device, and is Running again at the next request.
 * - **Closes** when the device reports the game stopped, when its replayed lines move to a new log file (a new launch),
 *   when a close rule fires (`close-rules.ts`), or when the seat is released.
 *
 * The session decides who holds the seat (`seat.ts`). It does not yet set the
 * server's own game state: device lines are processed in each device's replay
 * context whatever the session's state.
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { log } from '../log.ts';
import type { DeviceEntry } from './registry.ts';
import type { Seat } from './seat.ts';

/** A device silent this long is Detached: its session is kept, and the close rules may end it. */
export const DETACH_AFTER_MS = 60_000;

export type SessionState = 'idle' | 'running' | 'detached';

/** How a session closed, and the time its end is stamped with. */
export type SessionClose = { why: string; at: string };

export type StateEvent = Extract<DeviceEventType, { kind: 'state' }>;

/** What a `state` event did to the session; `wait` when another device holds the seat. */
export type StateOutcome = { result: 'done' | 'wait'; opened: boolean; closed: boolean };

export class Sessions {
    readonly seat: Seat;
    #now: () => number;

    constructor(seat: Seat, { now = Date.now }: { now?: () => number } = {}) {
        this.seat = seat;
        this.#now = now;
    }

    stateOf(device: DeviceEntry): SessionState {
        if (!device.sessionOpen) {
            return 'idle';
        }
        const silentFor = device.lastContact === null ? Infinity : this.#now() - device.lastContact;
        return silentFor >= DETACH_AFTER_MS ? 'detached' : 'running';
    }

    /**
     * A `state` event from a device the stream admitted. A running game opens
     * an idle session, if the seat is free; an open one is attached already,
     * since the event is contact. A stopped game closes it.
     */
    async onState(device: DeviceEntry, event: StateEvent): Promise<StateOutcome> {
        device.gameRunning = event.gameRunning;
        device.steamVRRunning = event.steamVRRunning;
        device.stateAt = event.at;
        if (event.gameRunning) {
            if (device.sessionOpen) {
                return { result: 'done', opened: false, closed: false };
            }
            // Two devices can both be admitted while the seat is free; the one that loses waits, and its
            // game-running event is kept so it takes the seat once the other's session ends.
            if (!(await this.seat.open(device))) {
                return { result: 'wait', opened: false, closed: false };
            }
            log.info('Device game session started', { deviceId: device.id, at: event.at, initial: event.initial });
            return { result: 'done', opened: true, closed: false };
        }
        const closed = await this.close(device, { why: 'game stopped', at: event.at });
        return { result: 'done', opened: false, closed };
    }

    /**
     * A keep-alive: the device has sent everything it had. An idle session
     * opens here when the device reports its game running and its last
     * `hello` did too, and the seat is free.
     *
     * @returns Whether it opened one
     */
    async onKeepAlive(device: DeviceEntry): Promise<boolean> {
        if (device.sessionOpen || !device.gameRunning || !device.runningAtHello || this.seat.holder() !== null) {
            return false;
        }
        if (!(await this.seat.open(device))) {
            return false;
        }
        log.info('Device game session started from a keep-alive', {
            deviceId: device.id,
            at: new Date(this.#now()).toJSON()
        });
        return true;
    }

    /** Closes a device's session, if it has one. @returns Whether it had one */
    async close(device: DeviceEntry, close: SessionClose): Promise<boolean> {
        return this.seat.close(device, `${close.why}, at ${close.at}`);
    }
}
