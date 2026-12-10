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

/**
 * Points upstream's pipeline address (`AppDebug.websocketDomain`) at the
 * stand-in for good. A sign-in sets the address from the login's endpoint
 * (`stores/auth.js`), and without this the client would open a pipeline of
 * its own beside the link: it would receive and answer notifications itself,
 * which only the server may do. Writes are ignored.
 */
export function pinPipelineAddress(appDebug: { websocketDomain: string }, sentinel = STAND_IN_SENTINEL) {
    Object.defineProperty(appDebug, 'websocketDomain', {
        configurable: true,
        enumerable: true,
        get: () => sentinel,
        set: () => {}
    });
}

type Held = { raw: string; at: number };

/** A string's length in UTF-8 bytes, without encoding it. */
export function utf8Length(text: string): number {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) {
            bytes += 1;
        } else if (code < 0x800) {
            bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            // A surrogate pair is one four-byte character.
            bytes += 4;
            i += 1;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

export type PipelineStandIn = ReturnType<typeof createPipelineStandIn>;

export function createPipelineStandIn({
    NativeWebSocket,
    onHoldOverflow,
    now = Date.now,
    limits = HOLD_LIMITS,
    sentinel = STAND_IN_SENTINEL,
    onOpened = () => {}
}: {
    /** The real constructor, for every other address. */
    NativeWebSocket: any;
    /** Held frames were dropped; called when the stand-in next opens. */
    onHoldOverflow: () => void;
    now?: () => number;
    limits?: { maxAgeMs: number; maxBytes: number };
    sentinel?: string;
    /**
     * Called after upstream's `onopen`, which marks the pipeline connected:
     * the shims put back the link's own state, so the status bar does not
     * say connected while the link is reconnecting.
     */
    onOpened?: () => void;
}) {
    let active: StandInSocket | null = null;
    let held: Held[] = [];
    let heldBytes = 0;
    let overflowed = false;

    function hold(raw: string) {
        const at = now();
        if (!overflowed) {
            held.push({ raw, at });
            heldBytes += utf8Length(raw);
        }
        if (overflowed || heldBytes > limits.maxBytes || at - held[0].at > limits.maxAgeMs) {
            held = [];
            heldBytes = 0;
            overflowed = true;
        }
    }

    function flush(socket: StandInSocket) {
        // The oldest frame may have waited past the limit with nothing held after it.
        if (held.length > 0 && now() - held[0].at > limits.maxAgeMs) {
            held = [];
            heldBytes = 0;
            overflowed = true;
        }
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
        static readonly CONNECTING = 0;
        static readonly OPEN = 1;
        static readonly CLOSING = 2;
        static readonly CLOSED = 3;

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
                onOpened();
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
            const opened = this.readyState === 1;
            this.readyState = 3;
            if (active === this) {
                active = null;
            }
            // As a real socket's: later, and unclean if it never opened.
            const event = opened
                ? { code: 1000, reason: '', wasClean: true }
                : { code: 1006, reason: '', wasClean: false };
            queueMicrotask(() => this.onclose?.(event));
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
