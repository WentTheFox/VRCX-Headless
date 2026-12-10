/**
 * A game-log row only the desktop can compute, sent to the server as a line
 * of the device channel. When VRChat crashes and the desktop relaunches it,
 * upstream writes an `Event` row saying so (`runRestartCrashedGameFlow`).
 * Nothing in VRChat's log says it, and in headless mode the desktop writes no
 * game-log row of its own, so the write becomes a synthetic `event` line,
 * which the server stores as it stores any line.
 *
 * The line cannot be read from the log again, so the outbox keeps it through
 * a replay. Upstream writes the same row for a real `event` line of the log,
 * which the reader has already copied to the outbox; that one is not sent
 * again. The photon and external-notifier events, which are not log lines,
 * are sent as lines too.
 */
import type { DeviceChannel } from './reader.ts';

export type ForwardedEntry = { created_at?: unknown; data?: unknown };

/** The synthetic line for an `Event` row: no log file, the row's time, the `event` type and its text. */
export function eventLine(entry: ForwardedEntry): string[] | null {
    if (typeof entry?.created_at !== 'string' || typeof entry.data !== 'string') {
        return null;
    }
    return ['', entry.created_at, 'event', entry.data];
}

/**
 * Stores the row as a kept line in the device outbox.
 *
 * @param channel The running device channel, or null when it did not start
 * @returns Whether the line was stored for the server
 */
export async function forwardEventLine(
    entry: ForwardedEntry,
    channel: Promise<DeviceChannel | null> | null,
    log: (message: string, detail?: unknown) => void = (message, detail) => console.warn(message, detail ?? '')
): Promise<boolean> {
    const item = eventLine(entry);
    if (item === null) {
        log('An event row the desktop could not send to the server: it has no time or text', entry);
        return false;
    }
    const running = await channel;
    if (running === null || running === undefined) {
        log('The device channel is not running: the event row is not sent to the server', entry);
        return false;
    }
    if (running.reader.copiedEvent(item[1], item[3])) {
        return false;
    }
    await running.sender.append({ kind: 'log', replay: false, item }, { keep: true });
    return true;
}
