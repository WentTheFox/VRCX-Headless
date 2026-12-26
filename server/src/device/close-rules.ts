/**
 * Ends a device's session the device can no longer end itself. A PC can lose
 * power, or the desktop client can be closed, without the game's stop ever
 * reaching the server. The server then closes the session on evidence that
 * play ended or moved elsewhere, never because the device is merely away: a
 * device that was only cut off sends its lines later, and every row is exact.
 *
 * For a session whose device has been silent 60 s (Detached):
 *
 * - VRChat shows the account offline: the game has ended. Stamped with the server's time.
 * - Another device reports its game running: the account is in use elsewhere. Stamped with that device's time.
 * - VRChat shows the account on a phone or standalone headset (`android`, `ios`) for N minutes. Stamped with the server's
 *   time.
 *
 * And for any session: its device reports the game running while VRChat
 * shows the account offline for N minutes. A device reporting a game VRChat
 * does not see must not hold the seat. Stamped with the server's time.
 *
 * A world change while the device is away closes nothing: it is not evidence
 * the game ended. N is `VRCX_SESSION_CLOSE_MINUTES`, 10 by default. The rules
 * are checked every 30 s and whenever the account's presence changes.
 */
import { log } from '../log.ts';
import type { DeviceEntry, DeviceRegistry } from './registry.ts';
import { DETACH_AFTER_MS, type SessionClose, type Sessions } from './session.ts';

export const CHECK_INTERVAL_MS = 30_000;

export const DEFAULT_SESSION_CLOSE_MINUTES = 10;

/** The account as VRChat shows it, from the server's copy of the current user. */
export type AccountPresence = { offline: boolean; platform: string | null };

const OTHER_PLATFORMS = new Set(['android', 'ios']);

/** N, from `VRCX_SESSION_CLOSE_MINUTES`; a value that is not a positive number gives the default. */
export function sessionCloseMinutes(env: NodeJS.ProcessEnv = process.env): number {
    const value = Number(env.VRCX_SESSION_CLOSE_MINUTES);
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_SESSION_CLOSE_MINUTES;
}

/** The account's presence as upstream's user store holds it, or null before the account is signed in. */
export function presenceOf(currentUser: any): AccountPresence | null {
    if (!currentUser?.id) {
        return null;
    }
    const location = currentUser.$locationTag ?? currentUser.location ?? '';
    return {
        // Not `state`: VRChat's /auth/user reports the account's own as offline even while it is in a world.
        offline: location === 'offline',
        platform: currentUser.presence?.platform ?? null
    };
}

export type CloseRulesOptions = {
    registry: DeviceRegistry;
    sessions: Sessions;
    /** Closes a session in its device's turn, if `stillApplies` holds then */
    close: (deviceId: string, close: SessionClose, stillApplies: (device: DeviceEntry) => boolean) => Promise<boolean>;
    presence: () => AccountPresence | null;
    now?: () => number;
    closeAfterMs?: number;
};

export class CloseRules {
    #options: CloseRulesOptions;
    #now: () => number;
    #closeAfterMs: number;
    #offlineSince: number | null = null;
    #elsewhereSince: number | null = null;
    /** The open session the checks last saw, and when (the server's clock): its grace periods start no earlier. */
    #session: { key: string; seenAt: number } | null = null;
    #timer: ReturnType<typeof setInterval> | null = null;
    #checking: Promise<unknown> = Promise.resolve();

    constructor(options: CloseRulesOptions) {
        this.#options = options;
        this.#now = options.now ?? Date.now;
        this.#closeAfterMs = options.closeAfterMs ?? sessionCloseMinutes() * 60_000;
    }

    /** Checks on a timer, until `stop`. */
    start(): this {
        this.#timer ??= setInterval(() => void this.check(), CHECK_INTERVAL_MS);
        this.#timer.unref?.();
        return this;
    }

    stop() {
        if (this.#timer !== null) {
            clearInterval(this.#timer);
            this.#timer = null;
        }
    }

    /** Checks the rules once, after any check still running. @returns The sessions it closed */
    check(): Promise<{ deviceId: string; close: SessionClose }[]> {
        const run = this.#checking.then(() => this.#check());
        this.#checking = run.catch((err) =>
            log.warn('Could not check the device session close rules', {
                message: err instanceof Error ? err.message : String(err)
            })
        );
        return run;
    }

    /** Reads the account's presence now, and moves the timers it drives. */
    #samplePresence(now: number) {
        const presence = this.#options.presence();
        this.#offlineSince = presence?.offline ? (this.#offlineSince ?? now) : null;
        this.#elsewhereSince =
            presence !== null && !presence.offline && OTHER_PLATFORMS.has(presence.platform ?? '')
                ? (this.#elsewhereSince ?? now)
                : null;
    }

    /** Notes the session `holder` holds, so evidence from before it opened does not count against it. */
    #noteSession(holder: DeviceEntry, now: number) {
        const key = `${holder.id} ${holder.sessionStartedAt ?? ''}`;
        if (this.#session?.key !== key) {
            this.#session = { key, seenAt: now };
        }
    }

    async #check(): Promise<{ deviceId: string; close: SessionClose }[]> {
        const now = this.#now();
        this.#samplePresence(now);
        const holder = this.#options.sessions.seat.holder();
        if (holder === null) {
            this.#session = null;
            return [];
        }
        this.#noteSession(holder, now);
        const close = this.#ruleFor(holder, now);
        if (close === null) {
            return [];
        }
        // The device may have come back, or the account's presence changed, while its turn came.
        const stillApplies = (device: DeviceEntry) => {
            const at = this.#now();
            this.#samplePresence(at);
            this.#noteSession(device, at);
            return this.#ruleFor(device, at)?.why === close.why;
        };
        if (!(await this.#options.close(holder.id, close, stillApplies))) {
            return [];
        }
        return [{ deviceId: holder.id, close }];
    }

    #ruleFor(holder: DeviceEntry, now: number): SessionClose | null {
        const serverTime = new Date(now).toJSON();
        // Idle time before this session's game started is not its grace period.
        const sessionSeenAt = this.#session?.seenAt ?? now;
        const lasted = (since: number | null) =>
            since !== null && now - Math.max(since, sessionSeenAt) >= this.#closeAfterMs;
        if (this.#options.sessions.stateOf(holder) === 'detached') {
            if (this.#offlineSince !== null) {
                return { why: 'VRChat shows the account offline', at: serverTime, seen: 'server' };
            }
            // Only a device in touch now: one that reported its game running and then went quiet proves nothing.
            const other = this.#options.registry
                .list()
                .find(
                    (device) =>
                        device.id !== holder.id &&
                        device.gameRunning &&
                        device.lastContact !== null &&
                        now - device.lastContact < DETACH_AFTER_MS
                );
            if (other !== undefined) {
                // A time from before this session began belongs to an earlier game of the other device's.
                const otherAt =
                    other.stateAt !== null &&
                    (holder.sessionStartedAt === null || other.stateAt >= holder.sessionStartedAt)
                        ? other.stateAt
                        : null;
                return {
                    why: `the game is running on ${other.name ?? other.id}`,
                    at: otherAt ?? serverTime,
                    seen: otherAt === null ? 'server' : 'unwatched'
                };
            }
            if (lasted(this.#elsewhereSince)) {
                return { why: 'VRChat shows the account on another platform', at: serverTime, seen: 'server' };
            }
            return null;
        }
        if (holder.gameRunning && lasted(this.#offlineSince)) {
            return { why: 'VRChat does not see the game the device reports', at: serverTime, seen: 'server' };
        }
        return null;
    }
}
