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
 * The session decides who holds the seat (`seat.ts`), and drives the server's
 * own game state through a `SessionGame` (device ingest): an open session is
 * upstream's game running, so its lines run in the shared stores, and the API
 * path stops writing world joins of its own.
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { log } from '../log.ts';
import type { DeviceEntry } from './registry.ts';
import type { Seat } from './seat.ts';

/** A device silent this long is Detached: its session is kept, and the close rules may end it. */
export const DETACH_AFTER_MS = 60_000;

export type SessionState = 'idle' | 'running' | 'detached';

/**
 * How a session closed, and the time its end is stamped with. `seen` says
 * whose time that is: the device's when it saw the game stop; `unwatched` when
 * the device was not watching (an `initial` event, a new log file, another
 * device's game); the server's when a rule or a person closed it, whose "left"
 * rows are then recorded so an unseen device's cursor skips them.
 */
export type SessionClose = { why: string; at: string; seen?: 'device' | 'unwatched' | 'server' };

/** A session that just opened: when the game started, as far as the server knows, and SteamVR's state. */
export type SessionOpen = { at: string; initial: boolean; steamVRRunning: boolean };

/** What a session's changes do to the server's game state; device ingest provides it. */
export interface SessionGame {
    opened(device: DeviceEntry, open: SessionOpen): Promise<void>;
    /** A running-game `state` event for a session already open: a reconnect's `initial` event, or SteamVR changed. */
    attached(device: DeviceEntry, event: StateEvent): Promise<void>;
    closed(device: DeviceEntry, close: SessionClose): Promise<void>;
}

export type StateEvent = Extract<DeviceEventType, { kind: 'state' }>;

/** Whether a `state` event was taken: `wait` when another device holds the seat. */
export type StateOutcome = 'done' | 'wait';

export class Sessions {
    readonly seat: Seat;
    #now: () => number;
    #game: SessionGame | null = null;

    constructor(seat: Seat, { now = Date.now }: { now?: () => number } = {}) {
        this.seat = seat;
        this.#now = now;
    }

    /** Lets each open and close drive the server's game state. */
    useGame(game: SessionGame) {
        this.#game = game;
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
                await this.#game?.attached(device, event);
                return 'done';
            }
            // Two devices can both be admitted while the seat is free; the one that loses waits, and its
            // game-running event is kept so it takes the seat once the other's session ends.
            if (!(await this.seat.open(device, event.at))) {
                return 'wait';
            }
            log.info('Device game session started', { deviceId: device.id, at: event.at, initial: event.initial });
            await this.#openGame(device, {
                at: event.at,
                initial: event.initial,
                steamVRRunning: event.steamVRRunning
            });
            return 'done';
        }
        // An `initial` event finds the game already stopped: the device was not watching when it closed, so the play
        // ends at the last line the server has from it.
        await this.close(
            device,
            event.initial
                ? { why: 'game found stopped', at: device.replayContext?.lastLineAt ?? event.at, seen: 'unwatched' }
                : { why: 'game stopped', at: event.at, seen: 'device' }
        );
        return 'done';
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
        const at = new Date(this.#now()).toJSON();
        log.info('Device game session started from a keep-alive', { deviceId: device.id, at });
        await this.#openGame(device, { at, initial: true, steamVRRunning: device.steamVRRunning });
        return true;
    }

    /**
     * Starts the game of a session the seat has just opened. If that fails the
     * seat is given up again, so the resent event opens it afresh: kept, the
     * event would find a session open whose game never started.
     */
    async #openGame(device: DeviceEntry, open: SessionOpen) {
        try {
            await this.#game?.opened(device, open);
        } catch (err) {
            await this.seat.close(device, 'its game could not be started');
            throw err;
        }
    }

    /**
     * Closes a device's session, if it has one, and ends its game. The seat is
     * held until the game has ended: released first, another desktop could open
     * a session whose game this close then stops, and a failed close could not
     * be tried again. @returns Whether it had one
     */
    async close(device: DeviceEntry, close: SessionClose): Promise<boolean> {
        if (!device.sessionOpen) {
            return false;
        }
        await this.#game?.closed(device, close);
        return this.seat.close(device, `${close.why}, at ${close.at}`);
    }

    /**
     * Closes a device's session at the server's time, as "release seat" and
     * forgetting the device ask. @returns Whether it held the seat
     */
    async release(device: DeviceEntry | undefined, why = 'seat released'): Promise<boolean> {
        if (device === undefined) {
            return false;
        }
        return this.close(device, { why, at: new Date(this.#now()).toJSON(), seen: 'server' });
    }
}
