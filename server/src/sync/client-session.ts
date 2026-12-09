/**
 * One `/api/sync` connection (docs/specs/single-owner-sync/04-sync-channel.md):
 * the `hello`, a resumed client's replay with flow control, live
 * messages in order behind it, the slow-consumer close, pings and idle
 * heartbeats.
 *
 * A replay can be 4 MiB, and the slow-consumer rule closes at 8 MiB
 * buffered, so without care a resume would trip the rule and loop. The
 * replay is therefore written only while the socket's buffer is below
 * 1 MiB, and the rule counts only what is buffered beyond the replay.
 */
import { CLOSE_CODES } from '../../../shared/protocol/version.ts';
import { log } from '../log.ts';
import type { ReplayEntry } from './replay-buffer.ts';

export type SessionLimits = {
    /** The replay is written only while the socket buffers less than this. */
    flushBelowBytes: number;
    /** Buffered bytes beyond the replay past which the client is closed as too slow. */
    slowConsumerBytes: number;
    pingIntervalMs: number;
    pongTimeoutMs: number;
    /** A heartbeat is sent after this long with nothing sent. */
    heartbeatIdleMs: number;
    /** How often a waiting replay checks the socket's buffer again. */
    drainPollMs: number;
};

export const DEFAULT_SESSION_LIMITS: SessionLimits = {
    flushBelowBytes: 1024 * 1024,
    slowConsumerBytes: 8 * 1024 * 1024,
    pingIntervalMs: 20_000,
    pongTimeoutMs: 10_000,
    heartbeatIdleMs: 15_000,
    drainPollMs: 10
};

/** The part of a `ws` socket a session uses, so tests can drive a fake one. */
export type SyncSocket = {
    readonly bufferedAmount: number;
    readyState: number;
    send(text: string): void;
    close(code?: number, reason?: string): void;
    terminate(): void;
    ping(): void;
    on(event: 'close' | 'pong' | 'error', listener: (...args: any[]) => void): unknown;
};

const OPEN = 1;

type Queued = { text: string; bytes: number; replay: boolean };

export class ClientSession {
    readonly socket: SyncSocket;
    readonly clientId: string;
    readonly jti: string | null;
    #limits: SessionLimits;
    #lastSeq: () => number;
    #onClose: (session: ClientSession) => void;
    #queue: Queued[] = [];
    #queuedLiveBytes = 0;
    /** Bytes handed to the socket, all of it and the replay's share, to tell what is still buffered. */
    #written = 0;
    #replayWritten = 0;
    #drainTimer: NodeJS.Timeout | null = null;
    #idleTimer: NodeJS.Timeout | null = null;
    #pingTimer: NodeJS.Timeout | null = null;
    #pongTimer: NodeJS.Timeout | null = null;
    #closed = false;
    #lastPongAt: number | null = null;

    constructor({
        socket,
        clientId,
        jti = null,
        hello,
        replay,
        lastSeq,
        limits = {},
        onClose
    }: {
        socket: SyncSocket;
        clientId: string;
        jti?: string | null;
        /** The serialised `hello`. */
        hello: string;
        replay: ReplayEntry[];
        /** The hub's last published `seq`, for heartbeats. */
        lastSeq: () => number;
        limits?: Partial<SessionLimits>;
        onClose: (session: ClientSession) => void;
    }) {
        this.socket = socket;
        this.clientId = clientId;
        this.jti = jti;
        this.#limits = { ...DEFAULT_SESSION_LIMITS, ...limits };
        this.#lastSeq = lastSeq;
        this.#onClose = onClose;
        socket.on('close', () => this.#cleanUp());
        // A protocol error (such as a frame over the size limit) ends the connection; unheard, it would end the server.
        socket.on('error', (err: Error) => {
            log.warn('Sync client socket error; dropping it', { client: this.clientId, message: err?.message });
            this.socket.terminate();
            this.#cleanUp();
        });
        socket.on('pong', () => {
            this.#lastPongAt = Date.now();
            if (this.#pongTimer) {
                clearTimeout(this.#pongTimer);
                this.#pongTimer = null;
            }
        });
        this.#write(hello, Buffer.byteLength(hello), false);
        for (const entry of replay) {
            this.#queue.push({ text: entry.text, bytes: entry.bytes, replay: true });
        }
        this.#pump();
        this.#pingTimer = setInterval(() => this.#ping(), this.#limits.pingIntervalMs);
        this.#pingTimer.unref?.();
    }

    /** When the client last answered a ping (`Date.now()`), or null before its first answer. */
    get lastPongAt(): number | null {
        return this.#lastPongAt;
    }

    get closed(): boolean {
        return this.#closed;
    }

    /** True while replayed messages are still waiting for the socket to drain. */
    get replaying(): boolean {
        return this.#queue.some((item) => item.replay);
    }

    /** A live message: sent at once, or queued behind a replay still in progress. */
    send(text: string, bytes: number = Buffer.byteLength(text)): void {
        if (this.#closed) {
            return;
        }
        if (this.#queue.length > 0) {
            this.#queue.push({ text, bytes, replay: false });
            this.#queuedLiveBytes += bytes;
        } else {
            this.#write(text, bytes, false);
        }
        this.#checkSlowConsumer();
    }

    close(code: number, reason = ''): void {
        if (this.#closed) {
            return;
        }
        try {
            this.socket.close(code, reason);
        } finally {
            this.#cleanUp();
        }
    }

    /**
     * What is buffered or queued beyond the replay: the replay drains first, so its share is what was written of it
     * less what has left.
     */
    backlogBytes(): number {
        const buffered = this.socket.bufferedAmount;
        const drained = this.#written - buffered;
        const replayStillBuffered = Math.max(0, this.#replayWritten - drained);
        return buffered - replayStillBuffered + this.#queuedLiveBytes;
    }

    #write(text: string, bytes: number, replay: boolean): void {
        if (this.socket.readyState !== OPEN) {
            return;
        }
        this.socket.send(text);
        this.#written += bytes;
        if (replay) {
            this.#replayWritten += bytes;
        }
        this.#armIdle();
    }

    #pump(): void {
        this.#drainTimer = null;
        if (this.#closed) {
            return;
        }
        while (this.#queue.length > 0 && this.socket.bufferedAmount < this.#limits.flushBelowBytes) {
            const item = this.#queue.shift();
            if (!item.replay) {
                this.#queuedLiveBytes -= item.bytes;
            }
            this.#write(item.text, item.bytes, item.replay);
        }
        if (this.#queue.length > 0) {
            this.#drainTimer = setTimeout(() => this.#pump(), this.#limits.drainPollMs);
            this.#drainTimer.unref?.();
        }
    }

    #checkSlowConsumer(): void {
        if (this.backlogBytes() > this.#limits.slowConsumerBytes) {
            log.warn('Sync client reading too slowly; closing it', { client: this.clientId });
            this.close(CLOSE_CODES.slowConsumer, 'Slow consumer');
        }
    }

    #armIdle(): void {
        if (this.#idleTimer) {
            clearTimeout(this.#idleTimer);
        }
        this.#idleTimer = setTimeout(() => this.#heartbeat(), this.#limits.heartbeatIdleMs);
        this.#idleTimer.unref?.();
    }

    #heartbeat(): void {
        this.#idleTimer = null;
        if (this.#closed) {
            return;
        }
        // Only once everything queued is out: a heartbeat says "you have everything up to this seq".
        if (this.#queue.length > 0) {
            this.#armIdle();
            return;
        }
        const text = JSON.stringify({ t: 'hb', seq: this.#lastSeq() });
        this.#write(text, Buffer.byteLength(text), false);
    }

    #ping(): void {
        if (this.#closed || this.#pongTimer) {
            return;
        }
        this.#pongTimer = setTimeout(() => {
            log.warn('Sync client did not answer a ping; dropping it', { client: this.clientId });
            this.socket.terminate();
            this.#cleanUp();
        }, this.#limits.pongTimeoutMs);
        this.#pongTimer.unref?.();
        this.socket.ping();
    }

    #cleanUp(): void {
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        for (const timer of [this.#drainTimer, this.#idleTimer, this.#pongTimer]) {
            if (timer) {
                clearTimeout(timer);
            }
        }
        if (this.#pingTimer) {
            clearInterval(this.#pingTimer);
        }
        this.#queue = [];
        this.#queuedLiveBytes = 0;
        this.#onClose(this);
    }
}
