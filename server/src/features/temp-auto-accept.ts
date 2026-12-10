/**
 * The temporary auto-accept list, held by the server: the friends whose
 * invite requests are accepted whatever the auto-accept settings say
 * (docs/specs/single-owner-sync/05-commit-gate.md).
 *
 * Only the server answers invite requests, so its copy of the list is the
 * one that counts. It drives the refs of the fork's module
 * (`src/shared/utils/tempAutoAccept.js`) in the server's process, which
 * upstream's `handlePipelineNotification` reads, and so works with every
 * client closed.
 *
 * It is kept in a server-only config key, so it survives a restart or a
 * redeploy, and it switches itself off a set number of hours after it was
 * turned on (a shared setting, 12 by default): a list left on would keep
 * inviting people long after it was forgotten. Clients read and change it
 * only through the `tempAutoAccept` RPC target; each change is published as
 * `changed: tempAutoAccept`.
 */
import { currentCaller } from '../rpc-caller.ts';
import { log } from '../log.ts';
import type { SetTempAutoAcceptEnabled, SetTempAutoAcceptUserIds } from '../upstream/temp-auto-accept.d.ts';

/** The server-only config key the list is kept in. */
export const TEMP_AUTO_ACCEPT_KEY = 'VRCXHeadless_TempAutoAccept';

/** More friends than anyone picks by hand: a bound on what a client may store. */
const MAX_USER_IDS = 1000;
const MAX_USER_ID_LENGTH = 64;
const HOUR_MS = 60 * 60 * 1000;
/** The longest the expiry timer sleeps before it looks at the clock again. */
const MAX_TIMER_MS = 60 * 1000;

/** What `get` answers. `endsAt` is when the list switches itself off, in epoch milliseconds, or null when off. */
export type TempAutoAcceptState = { enabled: boolean; userIds: string[]; endsAt: number | null };

type Stored = { enabled: boolean; userIds: string[]; enabledAt: number | null };

type Timers = {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (timer: unknown) => void;
};

const defaultTimers: Timers = {
    setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref?.();
        return timer;
    },
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>)
};

export type TempAutoAcceptDeps = {
    config: {
        getString: (key: string, defaultValue: string | null) => Promise<string | null>;
        setString: (key: string, value: string) => Promise<unknown>;
    };
    publish: (message: { t: 'changed'; set: 'tempAutoAccept'; by: string | null }) => unknown;
    /** The fork module's setters, whose refs the server's notification handler reads. */
    setEnabled: SetTempAutoAcceptEnabled;
    setUserIds: SetTempAutoAcceptUserIds;
    /** How long the list stays on, in hours, from the shared setting. */
    hours: () => number;
    now?: () => number;
    timers?: Timers;
};

function normaliseUserIds(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))];
}

function parseStored(raw: string | null): Stored {
    try {
        const value = raw === null ? null : JSON.parse(raw);
        const enabledAt = Number.isFinite(value?.enabledAt) ? Number(value.enabledAt) : null;
        const enabled = value?.enabled === true && enabledAt !== null;
        return { enabled, userIds: normaliseUserIds(value?.userIds), enabledAt: enabled ? enabledAt : null };
    } catch {
        return { enabled: false, userIds: [], enabledAt: null };
    }
}

/** The client that made the call, as `changed` names it, or null for the server's own change. */
function changedBy(): string | null {
    const caller = currentCaller();
    return caller.startsWith('client:') ? caller.slice('client:'.length) : null;
}

export type TempAutoAccept = ReturnType<typeof createTempAutoAccept>;

export function createTempAutoAccept(deps: TempAutoAcceptDeps) {
    const now = deps.now ?? Date.now;
    const timers = deps.timers ?? defaultTimers;
    let state: Stored = { enabled: false, userIds: [], enabledAt: null };
    let expiryTimer: unknown = null;
    /** Writes run one at a time, so the stored list is always the last change. */
    let writes: Promise<unknown> = Promise.resolve();

    function endsAt(): number | null {
        return state.enabled && state.enabledAt !== null ? state.enabledAt + deps.hours() * HOUR_MS : null;
    }

    function snapshot(): TempAutoAcceptState {
        return { enabled: state.enabled, userIds: [...state.userIds], endsAt: endsAt() };
    }

    function applyToRefs() {
        deps.setUserIds(state.userIds);
        deps.setEnabled(state.enabled);
    }

    /** Runs `step` after every earlier change, so each builds on the state the one before it left. */
    function queue<T>(step: () => Promise<T>): Promise<T> {
        const run = writes.then(step);
        writes = run.catch(() => {});
        return run;
    }

    async function store(updated: Stored, by: string | null): Promise<TempAutoAcceptState> {
        await deps.config.setString(TEMP_AUTO_ACCEPT_KEY, JSON.stringify(updated));
        state = updated;
        applyToRefs();
        arm();
        deps.publish({ t: 'changed', set: 'tempAutoAccept', by });
        return snapshot();
    }

    /**
     * Switches the list off when its end has passed. Run in the queue before
     * every answer, so a clock that jumped or a host that slept past the end
     * never answers with a list that should be off.
     */
    async function settleExpiry(): Promise<void> {
        const end = endsAt();
        if (end !== null && end <= now()) {
            log.info('Temporary auto-accept list switched itself off', { hours: deps.hours() });
            await store({ ...state, enabled: false, enabledAt: null }, null);
        }
    }

    /**
     * Applies `update` to the state as it is when the change's turn comes, not
     * when it was asked for, so concurrent changes do not undo each other.
     * `update` returns null for no change.
     */
    function change(update: (current: Stored) => Stored | null, by: string | null): Promise<TempAutoAcceptState> {
        return queue(async () => {
            await settleExpiry();
            const updated = update(state);
            return updated === null ? snapshot() : store(updated, by);
        });
    }

    function expire() {
        void queue(settleExpiry).catch((err) =>
            log.error('Could not switch the temporary auto-accept list off', { message: String(err?.message ?? err) })
        );
    }

    /**
     * Sets the timer for the list's end, or switches it off now when the end
     * has passed. The timer wakes at least once a minute to look again: a
     * timer alone runs late after a suspended host or a forward clock jump.
     */
    function arm() {
        if (expiryTimer !== null) {
            timers.clearTimeout(expiryTimer);
            expiryTimer = null;
        }
        const end = endsAt();
        if (end === null) {
            return;
        }
        const remaining = end - now();
        if (remaining <= 0) {
            expire();
            return;
        }
        expiryTimer = timers.setTimeout(
            () => {
                expiryTimer = null;
                arm();
            },
            Math.min(remaining, MAX_TIMER_MS)
        );
    }

    return {
        /** Reads the stored list into the refs; switches it off if it ended while the server was down. */
        async load(): Promise<void> {
            state = parseStored(await deps.config.getString(TEMP_AUTO_ACCEPT_KEY, null));
            applyToRefs();
            arm();
        },

        /**
         * Switches the list off at once if its end has passed, before an
         * automatic reply reads it: the refs go off now, the stored list in
         * turn. Synchronous, so the reply that follows sees it.
         */
        settleNow(): void {
            const end = endsAt();
            if (end !== null && end <= now()) {
                deps.setEnabled(false);
                expire();
            }
        },

        /** The hours setting changed: the list ends at its new time, which may be now. */
        hoursChanged(): void {
            arm();
        },

        stop(): void {
            if (expiryTimer !== null) {
                timers.clearTimeout(expiryTimer);
                expiryTimer = null;
            }
        },

        /** The RPC target. */
        target: {
            get(): Promise<TempAutoAcceptState> {
                return queue(async () => {
                    await settleExpiry();
                    return snapshot();
                });
            },
            async setEnabled(enabled: unknown): Promise<TempAutoAcceptState> {
                if (typeof enabled !== 'boolean') {
                    throw new TypeError('tempAutoAccept.setEnabled takes true or false');
                }
                // Turning it on starts its time; turning it off forgets it.
                return change(
                    (current) =>
                        enabled === current.enabled ? null : { ...current, enabled, enabledAt: enabled ? now() : null },
                    changedBy()
                );
            },
            async setUserIds(userIds: unknown): Promise<TempAutoAcceptState> {
                if (
                    !Array.isArray(userIds) ||
                    userIds.length > MAX_USER_IDS ||
                    userIds.some((id) => typeof id !== 'string' || id.length > MAX_USER_ID_LENGTH)
                ) {
                    throw new TypeError(
                        `tempAutoAccept.setUserIds takes at most ${MAX_USER_IDS} user ids of at most ${MAX_USER_ID_LENGTH} characters`
                    );
                }
                const ids = normaliseUserIds(userIds);
                return change((current) => ({ ...current, userIds: ids }), changedBy());
            }
        }
    };
}

let installed: TempAutoAccept | null = null;

/** Makes the list the `tempAutoAccept` RPC target answers from; null removes it. */
export function installTempAutoAccept(next: TempAutoAccept | null): void {
    installed?.stop();
    installed = next;
}

/** The RPC target, or null before the server has loaded the list. */
export function tempAutoAcceptTarget(): TempAutoAccept['target'] | null {
    return installed?.target ?? null;
}
