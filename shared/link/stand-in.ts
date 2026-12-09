/**
 * What upstream's `src/services/websocket.js` gets instead of a real socket
 * (docs/specs/single-owner-sync/04-sync-channel.md): a `WebSocket` that
 * opens once and never closes on its own, fed the `raw` of each `vrc`
 * message. A reconnect of the real connection is invisible to upstream, so
 * upstream's own reconnect and catch-up never run; the link resumes or
 * catches up instead.
 *
 * The shims install it as `window.WebSocket`. It stands in only for the
 * sentinel address the shims point upstream at; any other address gets the
 * real constructor.
 *
 * Upstream opens its socket only once the friends list has loaded, so
 * frames that arrive before then are held and delivered when it opens.
 * Past 60 seconds or 16 MiB the hold is dropped, and once the stand-in
 * opens the link is asked to catch up instead.
 */

export const STAND_IN_SENTINEL = 'vrcx-sync:';

export const HOLD_LIMITS = { maxAgeMs: 60_000, maxBytes: 16 * 1024 * 1024 };

type Held = { raw: string; at: number };

export type PipelineStandIn = ReturnType<typeof createPipelineStandIn>;

export function createPipelineStandIn({
    NativeWebSocket,
    onHoldOverflow,
    now = Date.now,
    limits = HOLD_LIMITS,
    sentinel = STAND_IN_SENTINEL
}: {
    /** The real constructor, for every other address. */
    NativeWebSocket: any;
    /** Held frames were dropped; called when the stand-in next opens. */
    onHoldOverflow: () => void;
    now?: () => number;
    limits?: { maxAgeMs: number; maxBytes: number };
    sentinel?: string;
}) {
    let active: StandInSocket | null = null;
    let held: Held[] = [];
    let heldBytes = 0;
    let overflowed = false;

    function hold(raw: string) {
        const at = now();
        if (!overflowed) {
            held.push({ raw, at });
            heldBytes += raw.length;
        }
        if (overflowed || heldBytes > limits.maxBytes || at - held[0].at > limits.maxAgeMs) {
            held = [];
            heldBytes = 0;
            overflowed = true;
        }
    }

    function flush(socket: StandInSocket) {
        if (overflowed) {
            overflowed = false;
            onHoldOverflow();
            return;
        }
        const frames = held;
        held = [];
        heldBytes = 0;
        for (const frame of frames) {
            if (active !== socket || socket.readyState !== 1) {
                // Closed while delivering: keep the rest for the next one.
                for (const rest of frames.slice(frames.indexOf(frame))) hold(rest.raw);
                return;
            }
            socket.onmessage?.({ data: frame.raw });
        }
    }

    class StandInSocket {
        onopen: ((event?: unknown) => void) | null = null;
        onclose: ((event: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
        onerror: ((event?: unknown) => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        readyState = 0;
        readonly url: string;

        // A constructor may return another object: any address but the sentinel gets a real socket.
        // oxlint-disable-next-line typescript/consistent-return
        constructor(url: string | URL, protocols?: string | string[]) {
            const address = String(url);
            if (!address.startsWith(sentinel)) {
                return new NativeWebSocket(url, protocols);
            }
            this.url = address;
            // The stand-in tracks the one socket upstream has open.
            // oxlint-disable-next-line typescript/no-this-alias
            active = this;
            queueMicrotask(() => {
                if (this.readyState !== 0) {
                    return;
                }
                this.readyState = 1;
                this.onopen?.();
                flush(this);
            });
        }

        send() {
            // Upstream never sends on the pipeline.
        }

        /** Upstream's own close (a logout, `reconnectWebSocket`): it closes as a real socket would. */
        close() {
            if (this.readyState === 3) {
                return;
            }
            this.readyState = 3;
            if (active === this) {
                active = null;
            }
            this.onclose?.({ code: 1000, reason: '', wasClean: true });
        }
    }

    /** Delivers a frame to upstream's socket, or holds it until one is open. */
    function deliver(raw: string) {
        const socket = active;
        if (socket && socket.readyState === 1) {
            socket.onmessage?.({ data: raw });
            return;
        }
        hold(raw);
    }

    return {
        WebSocket: StandInSocket,
        deliver,
        isOpen: () => active?.readyState === 1,
        heldCount: () => held.length
    };
}
