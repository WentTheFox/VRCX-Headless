/**
 * Publishes every frame of the server's VRChat pipeline on the sync hub as
 * a `vrc` message (docs/specs/single-owner-sync/04-sync-channel.md §3, §4.3).
 *
 * `src/services/websocket.js` makes the only `new WebSocket()` in the
 * server's closure, so subclassing the global constructor sees every
 * pipeline frame and nothing else. The listener is added in the constructor,
 * before upstream assigns `.onmessage`, and listeners run in the order they
 * were added: a frame is published before the server handles it, so the
 * rows the server writes for it always follow it on the channel.
 *
 * The tap also watches the socket's closes. Upstream's own flag for an
 * unexpected close is private to `websocket.js`, so a new socket opening
 * after one that closed with anything but 1000 or 1001 is taken as the
 * server's pipeline reconnecting: frames were lost in between for every
 * client, and each is told to rebuild.
 */
import type { SyncHub } from './hub.ts';

const CLEAN_CLOSE_CODES = new Set([1000, 1001]);

export type TapTarget = Pick<SyncHub, 'publish' | 'onResyncNeeded'>;

/**
 * Wraps whatever `globalThis.WebSocket` is now (the User-Agent polyfill's
 * subclass), so the tap still sends VRChat its User-Agent.
 *
 * @returns Restores the previous constructor
 */
export function installPipelineTap(hub: TapTarget, target: { WebSocket: any } = globalThis): () => void {
    const Previous = target.WebSocket;
    let lastCloseCode: number | null = null;

    class TappedWebSocket extends Previous {
        constructor(url: string | URL, options?: unknown) {
            super(url, options);
            this.addEventListener('message', (event: { data: string }) => {
                hub.publish({ t: 'vrc', raw: String(event.data) });
            });
            this.addEventListener('open', () => {
                const previous = lastCloseCode;
                lastCloseCode = null;
                if (previous !== null && !CLEAN_CLOSE_CODES.has(previous)) {
                    hub.onResyncNeeded('pipeline');
                }
            });
            this.addEventListener('close', (event: { code: number }) => {
                lastCloseCode = event.code;
            });
        }
    }
    target.WebSocket = TappedWebSocket;
    return () => {
        if (target.WebSocket === TappedWebSocket) {
            target.WebSocket = Previous;
        }
    };
}
