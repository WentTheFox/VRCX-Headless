/**
 * `changed` messages: a set clients re-read because a row cannot carry the
 * change (a friend-log entry, a game-log row updated by id). At most one
 * message per set per second: the first change of a quiet set goes out at
 * once, and the changes that follow within the second are merged into one
 * message at its end.
 *
 * `by` names the client that caused the change, so that client can ignore a
 * message about its own write. A merged message keeps it only when every
 * change it stands for came from that one client; otherwise it is null, or a
 * client would skip another's change along with its own.
 */
import type { ChangedType } from '../../../shared/protocol/messages.ts';

export type ChangedSet = ChangedType['set'];

export type PublishChanged = (message: { t: 'changed'; set: ChangedSet; by: string | null }) => unknown;

/** The shortest time between two `changed` messages for one set. */
export const CHANGED_WINDOW_MS = 1000;

export type ChangedPublisher = {
    publishChanged(set: ChangedSet, by: string | null): void;
    /** Drops what is waiting for its window to end. */
    stop(): void;
};

export function createChangedPublisher(
    publish: PublishChanged,
    { windowMs = CHANGED_WINDOW_MS }: { windowMs?: number } = {}
): ChangedPublisher {
    /** Sets whose window is open, with the merged change waiting for its end, if any. */
    const windows = new Map<
        ChangedSet,
        { timer: ReturnType<typeof setTimeout>; waiting: { by: string | null } | null }
    >();

    function open(set: ChangedSet) {
        const timer = setTimeout(() => {
            const waiting = windows.get(set)?.waiting ?? null;
            windows.delete(set);
            if (waiting !== null) {
                send(set, waiting.by);
            }
        }, windowMs);
        timer.unref?.();
        windows.set(set, { timer, waiting: null });
    }

    function send(set: ChangedSet, by: string | null) {
        publish({ t: 'changed', set, by });
        open(set);
    }

    return {
        publishChanged(set, by) {
            const window = windows.get(set);
            if (window === undefined) {
                send(set, by);
                return;
            }
            if (window.waiting === null) {
                window.waiting = { by };
            } else if (window.waiting.by !== by) {
                window.waiting.by = null;
            }
        },
        stop() {
            for (const { timer } of windows.values()) {
                clearTimeout(timer);
            }
            windows.clear();
        }
    };
}
