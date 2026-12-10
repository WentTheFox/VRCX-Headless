/**
 * Publishes every frame of the server's VRChat pipeline on the sync hub as
 * a `vrc` message (docs/specs/single-owner-sync/04-sync-channel.md).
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
 * after one that VRChat closed with anything but 1000 or 1001 is taken as the
 * server's pipeline reconnecting: frames were lost in between for every
 * client, and each is told to rebuild.
 */
import { relayPolicy } from '../../../shared/protocol/relay-policy.ts';
import { log } from '../log.ts';
import type { SyncHub } from './hub.ts';

/**
 * Closes after which nothing was lost. 1005 ("no status") is not one: VRChat
 * or a proxy in front of it can end the pipeline with an empty close frame.
 * The server's own closes (upstream's `closeWebSocket()`, on a logout or a
 * shutdown, also arrive as 1005) are told apart by the tap's `close()`
 * instead: a sign-in after them is reported by the session supervisor, so
 * counting them here too would ask every client to rebuild twice.
 */
const CLEAN_CLOSE_CODES = new Set([1000, 1001]);

const reportedUnknownTypes = new Set<string>();

/** A frame's `type`, or null for one that is not a JSON object with a string type. */
function frameType(raw: string): string | null {
    try {
        const type = (JSON.parse(raw) as { type?: unknown } | null)?.type;
        return typeof type === 'string' ? type : null;
    } catch {
        return null;
    }
}

/**
 * Whether a frame is relayed as it arrived. A type the relay policy does not
 * know is relayed too, and logged once: a new upstream type must not vanish
 * at run time (the relay-policy contract test is what fails on it).
 */
export function relaysRaw(raw: string): boolean {
    const type = frameType(raw);
    const policy = type === null ? 'unknown' : relayPolicy(type);
    if (policy === 'unknown') {
        const label = type ?? '(no type)';
        if (!reportedUnknownTypes.has(label)) {
            reportedUnknownTypes.add(label);
            log.warn('Pipeline frame of a type the relay policy does not list; relayed as it arrived', { type: label });
        }
        return true;
    }
    return policy === 'raw';
}

export type TapTarget = Pick<SyncHub, 'publish' | 'onResyncNeeded'> & Partial<Pick<SyncHub, 'notePipelineFrame'>>;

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
        /** Set when the server itself closes the socket, so the close is not taken for a lost connection. */
        closedByServer = false;

        close(...args: unknown[]) {
            this.closedByServer = true;
            return super.close(...args);
        }

        constructor(url: string | URL, options?: unknown) {
            super(url, options);
            this.addEventListener('message', (event: { data: string }) => {
                hub.notePipelineFrame?.();
                const raw = String(event.data);
                if (relaysRaw(raw)) {
                    hub.publish({ t: 'vrc', raw });
                }
            });
            this.addEventListener('open', () => {
                const previous = lastCloseCode;
                lastCloseCode = null;
                if (previous !== null && !CLEAN_CLOSE_CODES.has(previous)) {
                    hub.onResyncNeeded('pipeline');
                }
            });
            this.addEventListener('close', (event: { code: number }) => {
                lastCloseCode = this.closedByServer ? 1000 : event.code;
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
