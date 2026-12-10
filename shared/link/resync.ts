/**
 * The resync: how a client rebuilds its state in place after a gap the channel could not
 * replay, without signing out and without announcing old events.
 *
 * The link starts it and hands it every replicated message while it runs.
 * It holds them, mutes alerts, re-reads the settings, reloads from VRChat in
 * one of two forms, re-reads the tables, then delivers what it held. Every
 * call into upstream is one of the link's actions.
 *
 * - **Full form**: upstream's own friends-list flow, with its logout branch disabled; used in every browser and on a
 *   desktop whose game is not running.
 * - **Desktop form**: on a desktop whose game is running. It never clears upstream's "friends loaded" flag, because
 *   clearing it makes the stores rebuild the instance state the desktop keeps from its own log.
 *
 * A client that is not signed in only re-reads the settings: its sign-in
 * loads the rest. One still signing in is waited for first, so the rebuild
 * never runs upstream's friends-list flow beside the sign-in's own; and one
 * that signs out while the rebuild runs gets no further step.
 *
 * Alerts and request-error toasts are muted only while a run is active.
 * Between a failed run and its retry the mute is off, so errors in the
 * meantime are shown, while the held messages keep waiting for the retry.
 */
import type { LinkActions, ResyncForm } from './actions.ts';

/** Message types held while a resync runs, and delivered when it ends. */
export const HELD_TYPES = new Set(['vrc', 'observed', 'row', 'changed', 'notification', 'notice', 'config']);

export const RESYNC_LIMITS = {
    /** A hold longer than this, or larger, is dropped and the resync starts again. */
    holdMs: 60_000,
    /** The size of the hub's own buffer. */
    holdBytes: 16 * 1024 * 1024,
    /** A sign-in still loading after this long is treated as a failed run, and retried. */
    signInSettleMs: 120_000,
    retryFirstMs: 2_000,
    retryMaxMs: 60_000,
    /** Each retry delay is moved by up to this fraction either way. */
    jitter: 0.2
};

export const RESYNC_FAILED_TOAST =
    'Could not refresh from VRChat after reconnecting to the VRCX server. Retrying in the background.';

type HeldMessage = { message: Record<string, any>; bytes: number };

export type ResyncTimers = {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
};

export type Resync = ReturnType<typeof createResync>;

export function createResync({
    actions,
    deliver,
    position,
    timers,
    now = Date.now,
    random = Math.random,
    log = console
}: {
    actions: LinkActions;
    /** Hands a held message to the link's dispatch. */
    deliver: (message: Record<string, any>) => void;
    /** The link's epoch and the `seq` of the last message it received. */
    position: () => { epoch: string | null; seq: number };
    timers: ResyncTimers;
    now?: () => number;
    random?: () => number;
    log?: Pick<Console, 'error' | 'warn'>;
}) {
    let holding = false;
    let held: HeldMessage[] = [];
    let heldBytes = 0;
    let holdStartedAt = 0;
    let running = false;
    /** Something arrived during a run that the run may not have seen: run again before delivering. */
    let again = false;
    let retryTimer: unknown = null;
    let failures = 0;
    /** Bumped by `stop`, so a run still in flight afterwards changes nothing. */
    let generation = 0;
    /** Stops a run's wait for a sign-in, on `stop` or when the wait times out. */
    let signInWait: AbortController | null = null;
    /** Where the last run started; a second trigger for the same gap runs nothing. */
    let startedAt: { epoch: string | null; seq: number } | null = null;
    /**
     * A failed run started upstream's friends-list flow, which cleared "friends loaded": the signed-in user now
     * looks like a sign-in in progress, and the retry must not wait for one.
     */
    let clearedFriendsLoaded = false;

    function samePosition(a: { epoch: string | null; seq: number } | null) {
        const b = position();
        return a !== null && a.epoch === b.epoch && a.seq === b.seq;
    }

    function beginHold() {
        holding = true;
        held = [];
        heldBytes = 0;
        holdStartedAt = now();
    }

    function endHold() {
        holding = false;
        held = [];
        heldBytes = 0;
    }

    /** Starts a resync, or asks the one running to run again. */
    function start() {
        if (running) {
            if (!samePosition(startedAt)) {
                again = true;
            }
            return;
        }
        if (retryTimer !== null) {
            // A new trigger while waiting to retry: retry now.
            timers.clearTimeout(retryTimer);
            retryTimer = null;
        } else if (!holding && samePosition(startedAt)) {
            return;
        }
        void run();
    }

    /**
     * Takes a replicated message while a resync runs. Returns false when no
     * resync is running, and the link dispatches the message itself.
     */
    function hold(message: Record<string, any>, bytes: number): boolean {
        if (!holding) {
            return false;
        }
        if (heldBytes + bytes > RESYNC_LIMITS.holdBytes || now() - holdStartedAt > RESYNC_LIMITS.holdMs) {
            log.warn('Sync: messages held during a resync passed their limit; dropped them and starting again');
            endHold();
            beginHold();
            held.push({ message, bytes });
            heldBytes += bytes;
            if (running) {
                again = true;
            } else {
                start();
            }
            return true;
        }
        held.push({ message, bytes });
        heldBytes += bytes;
        return true;
    }

    async function run() {
        const mine = generation;
        running = true;
        again = false;
        startedAt = position();
        if (!holding) {
            beginHold();
        }
        try {
            // Before the mute: a sign-in still loading shows its own errors as upstream's does. Not when this
            // resync's own failed rebuild left "friends loaded" clear: no sign-in would ever set it again.
            if (!(clearedFriendsLoaded && actions.isSignedIn())) {
                await untilSignInSettled();
            }
            if (mine !== generation) {
                return;
            }
            actions.setResyncing(true);
            for (;;) {
                // oxlint-disable-next-line no-await-in-loop -- a run again starts only once the one before has finished
                const reloadSeq = await rebuild();
                if (mine !== generation) {
                    return;
                }
                if (again) {
                    again = false;
                    startedAt = position();
                    continue;
                }
                // Delivered while still muted, deliberately: held messages are what the user missed, not news.
                deliverHeld(reloadSeq);
                break;
            }
            failures = 0;
            clearedFriendsLoaded = false;
            endHold();
            actions.setResyncing(false);
        } catch (err) {
            if (mine !== generation) {
                return;
            }
            failures += 1;
            log.error(`Sync: resync failed (attempt ${failures}); retrying`, err);
            if (failures === 1) {
                actions.toast('warning', RESYNC_FAILED_TOAST);
            }
            // Unmuted while waiting, so errors meanwhile are shown; still holding, and the retry delivers what
            // arrived meanwhile.
            actions.setResyncing(false);
            retryTimer = timers.setTimeout(() => {
                retryTimer = null;
                void run();
            }, retryDelay());
        } finally {
            if (mine === generation) {
                running = false;
            }
        }
    }

    /**
     * The action's wait for a sign-in, given up after `signInSettleMs`: a
     * sign-in that never finishes (its friends list failed, with the logout
     * branch off) goes to the retry path instead of holding messages forever.
     */
    async function untilSignInSettled(): Promise<void> {
        const controller = new AbortController();
        signInWait = controller;
        const timer = timers.setTimeout(
            () => controller.abort(new Error('The sign-in in progress did not finish')),
            RESYNC_LIMITS.signInSettleMs
        );
        try {
            await actions.untilSignInSettled(controller.signal);
        } finally {
            timers.clearTimeout(timer);
            if (signInWait === controller) {
                signInWait = null;
            }
        }
    }

    function retryDelay(): number {
        const base = Math.min(RESYNC_LIMITS.retryFirstMs * 2 ** (failures - 1), RESYNC_LIMITS.retryMaxMs);
        return Math.round(base * (1 + RESYNC_LIMITS.jitter * (random() * 2 - 1)));
    }

    /**
     * Re-reads settings and reloads from VRChat. Returns the `seq` of the
     * last message received when the reload started, or null for a client
     * that is not signed in, or signs out on the way.
     */
    async function rebuild(): Promise<number | null> {
        if (!actions.isSignedIn()) {
            await actions.rereadConfig(position().epoch);
            return null;
        }
        await actions.rereadConfig(position().epoch);
        const form: ResyncForm = (await actions.isGameRunning()) ? 'desktop' : 'full';
        const reloadSeq = position().seq;
        const steps: (() => Promise<void>)[] = [
            () => actions.reloadCurrentUser(),
            ...(form === 'full'
                ? [
                      async () => {
                          clearedFriendsLoaded = true;
                          await actions.runInitFriendsListFlow();
                          if (actions.isSignedIn() && !actions.isFriendsLoaded()) {
                              throw new Error('The friends list did not load');
                          }
                      }
                  ]
                : [() => actions.refreshFriends(), () => actions.runFriendsListLaterSteps()]),
            () => actions.runLoginLoaders(form),
            async () => {
                if (actions.isFriendsLoaded()) {
                    await actions.loadGroupInstances();
                }
            },
            () => actions.reloadTable('feed'),
            () => actions.reloadTable('gameLog'),
            () => actions.initFriendLogHistoryTable(),
            () => actions.initNotifications()
        ];
        for (const step of steps) {
            // Signed out meanwhile: the next sign-in loads the rest, and a step now would sign back in.
            if (!actions.isSignedIn()) {
                return null;
            }
            // oxlint-disable-next-line no-await-in-loop -- each step reads what the one before loaded
            await step();
        }
        return reloadSeq;
    }

    /**
     * Pipeline frames and observations at or before the reload's
     * start describe what the reload read, and are dropped; everything else
     * is delivered in order. Signed out, only settings are delivered.
     */
    function deliverHeld(reloadSeq: number | null) {
        const messages = held.map((entry) => entry.message);
        endHold();
        for (const message of messages) {
            if (reloadSeq === null) {
                if (message.t === 'config') {
                    deliver(message);
                }
                continue;
            }
            if ((message.t === 'vrc' || message.t === 'observed') && message.seq <= reloadSeq) {
                continue;
            }
            // Delivered whatever their `seq`: the config cache replaces an entry only with one at the same or a newer
            // version, so a setting the reload already read is not set back.
            deliver(message);
        }
    }

    /** Abandons a resync: the link has stopped. */
    function stop() {
        generation += 1;
        clearedFriendsLoaded = false;
        signInWait?.abort(new Error('The sync link stopped'));
        signInWait = null;
        if (retryTimer !== null) {
            timers.clearTimeout(retryTimer);
            retryTimer = null;
        }
        const wasHolding = holding || running;
        running = false;
        endHold();
        if (wasHolding) {
            actions.setResyncing(false);
        }
    }

    return {
        start,
        hold,
        stop,
        get running() {
            return running || retryTimer !== null;
        }
    };
}
