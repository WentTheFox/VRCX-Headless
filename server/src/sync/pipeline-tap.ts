/**
 * Publishes every frame of the server's VRChat pipeline on the sync hub as
 * a `vrc` message (docs/architecture/sync-channel.md).
 *
 * `src/services/websocket.js` makes the only `new WebSocket()` in the
 * server's closure, so subclassing the global constructor sees every
 * pipeline frame. `serve` taps only sockets to upstream's pipeline address
 * (`AppDebug.websocketDomain`), so one a later module opens elsewhere is
 * never published to clients. The listener is added in the constructor,
 * before upstream assigns `.onmessage`, and listeners run in the order they
 * were added: a frame is published before the server handles it, so the
 * rows the server writes for it always follow it on the channel.
 *
 * What the server missed while its pipeline was down reaches clients through
 * its catch-up fetches, published as `observed` messages
 * (`ingest/rest-observer.ts`), not through the tap.
 */
import { relayPolicy } from '../../../shared/protocol/relay-policy.ts';
import { log } from '../log.ts';
import type { SyncHub } from './hub.ts';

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

/**
 * Whether a socket's address is the pipeline's: the origin of
 * `websocketDomain`, read when the socket opens (a custom endpoint can change it).
 */
export function isPipelineUrl(url: string | URL, websocketDomain: string): boolean {
    const target = URL.parse(String(url));
    const pipeline = URL.parse(websocketDomain);
    return target !== null && pipeline !== null && target.origin === pipeline.origin;
}

export type TapTarget = Pick<SyncHub, 'publish'> & Partial<Pick<SyncHub, 'notePipelineFrame'>>;

/**
 * Wraps whatever `globalThis.WebSocket` is now (the User-Agent polyfill's
 * subclass), so the tap still sends VRChat its User-Agent.
 *
 * @param isPipeline Which sockets are tapped, by their address; all of them by default
 * @returns Restores the previous constructor
 */
export function installPipelineTap(
    hub: TapTarget,
    target: { WebSocket: any } = globalThis,
    isPipeline: (url: string | URL) => boolean = () => true
): () => void {
    const Previous = target.WebSocket;

    class TappedWebSocket extends Previous {
        constructor(url: string | URL, options?: unknown) {
            super(url, options);
            if (!isPipeline(url)) {
                return;
            }
            this.addEventListener('message', (event: { data: string }) => {
                hub.notePipelineFrame?.();
                const raw = String(event.data);
                if (relaysRaw(raw)) {
                    hub.publish({ t: 'vrc', raw });
                }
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
