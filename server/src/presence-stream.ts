/**
 * `GET /api/v1/presence/stream`: the presence feed as server-sent events, one
 * whole snapshot per `data:` line, the current one first. A stream outlives the
 * request that authenticated it, so it ends itself when its key is revoked or
 * expires.
 */
import { onApiKeyRevoked } from './api-keys.ts';
import type { PresenceFeed } from './presence.ts';

/**
 * A comment line this often lets both ends tell a quiet stream from a dead
 * connection, and keeps a proxy from closing it as idle.
 */
export const HEARTBEAT_MS = 25_000;

const open = new Set<() => void>();

export function openPresenceStream(
    res: import('node:http').ServerResponse,
    feed: PresenceFeed,
    key: { id: string; expiresAt: string | null },
    { heartbeatMs = HEARTBEAT_MS }: { heartbeatMs?: number } = {}
): void {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream;charset=utf-8',
        'Cache-Control': 'no-store',
        // nginx buffers a response until it ends otherwise.
        'X-Accel-Buffering': 'no'
    });
    const unsubscribe = feed.subscribe((snapshot) => res.write(`data: ${JSON.stringify(snapshot)}\n\n`));
    const heartbeat = setInterval(() => {
        if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now()) {
            end();
            return;
        }
        res.write(':\n\n');
    }, heartbeatMs);
    heartbeat.unref();
    const unwatchKey = onApiKeyRevoked((id) => {
        if (id === key.id) {
            end();
        }
    });
    function cleanUp() {
        clearInterval(heartbeat);
        unsubscribe();
        unwatchKey();
        open.delete(end);
    }
    function end() {
        cleanUp();
        res.end();
    }
    open.add(end);
    res.on('close', cleanUp);
}

/** For shutdown: `server.close()` waits for every response still being written. */
export function closePresenceStreams(): void {
    for (const end of open) {
        end();
    }
}
