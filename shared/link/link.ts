/**
 * The client's end of the sync channel (docs/specs/single-owner-sync/04-sync-channel.md):
 * one connection to `/api/sync` that resumes after a short drop, notices a
 * gap itself, and hands each message to the action that applies it. Both
 * clients use it, each with its own transport and actions.
 *
 * The link owns the order of things: connect, resume or catch up, dispatch,
 * reconnect with back-off. Every call into upstream is an action the client
 * passed in, so nothing here imports upstream.
 */
import { decodeRpcValue, rpcReplacer } from '../protocol/codec.ts';
import type { ProtocolCloseReasonType } from '../protocol/messages.ts';
import { CLOSE_CODES, PROTOCOL } from '../protocol/version.ts';
import type { LinkActions, LinkState } from './actions.ts';
import type { LinkTransport } from './transport.ts';

/** Messages that carry a `seq`; the link checks each is the one after the last. */
const REPLICATED = new Set(['vrc', 'observed', 'row', 'changed', 'notification', 'notice', 'config']);

export const LINK_TIMINGS = {
    /** Reconnect when nothing at all has arrived for this long (the server sends a heartbeat after 15 s). */
    silenceMs: 45_000,
    backoffFirstMs: 1_000,
    backoffMaxMs: 10_000,
    /** Each back-off delay is moved by up to this fraction either way, so clients do not reconnect in step. */
    jitter: 0.2,
    rpcTimeoutMs: 60_000
};

export type LinkTimers = {
    setTimeout: (fn: () => void, ms: number) => unknown;
    clearTimeout: (handle: unknown) => void;
};

const defaultTimers: LinkTimers = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>)
};

function parseReason(reason: string): ProtocolCloseReasonType | null {
    try {
        const parsed = JSON.parse(reason);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

export type RpcTarget = 'db' | 'config' | 'webapi' | 'update' | 'usercache' | 'entitycache' | 'apikeys';

export type Link = ReturnType<typeof createLink>;

export function createLink({
    transport,
    actions,
    clientId,
    validate = false,
    timers = defaultTimers,
    random = Math.random,
    log = console
}: {
    transport: LinkTransport;
    actions: LinkActions;
    clientId: string;
    /** Development builds check every frame against the message schemas. */
    validate?: boolean;
    timers?: LinkTimers;
    random?: () => number;
    log?: Pick<Console, 'error' | 'warn'>;
}) {
    let state: LinkState = 'connecting';
    let epoch: string | null = null;
    let lastSeq = 0;
    let everConnected = false;
    let attempt = 0;
    let started = false;
    let reconnectTimer: unknown = null;
    let silenceTimer: unknown = null;
    let parseServerMessage: ((value: unknown) => { success: boolean; error?: unknown }) | null = null;

    function setState(next: LinkState) {
        if (state !== next) {
            state = next;
            actions.onStateChange(next);
        }
    }

    function stopped() {
        return state === 'versionMismatch' || state === 'stopped';
    }

    function clearTimer(timer: unknown) {
        if (timer !== null) {
            timers.clearTimeout(timer);
        }
    }

    function armSilence() {
        clearTimer(silenceTimer);
        silenceTimer = timers.setTimeout(() => {
            silenceTimer = null;
            log.warn('Sync channel silent; reconnecting');
            reconnect(0);
        }, LINK_TIMINGS.silenceMs);
    }

    function query(): string {
        const params = new URLSearchParams({ protocol: String(PROTOCOL), client: clientId });
        if (epoch !== null) {
            params.set('epoch', epoch);
            params.set('after', String(lastSeq));
        }
        return params.toString();
    }

    function connect() {
        reconnectTimer = null;
        if (stopped()) {
            return;
        }
        setState(everConnected ? 'reconnecting' : 'connecting');
        armSilence();
        transport.open(query(), { open: () => {}, message: onMessage, close: onClose });
    }

    function backoffDelay(): number {
        const base = Math.min(LINK_TIMINGS.backoffFirstMs * 2 ** attempt, LINK_TIMINGS.backoffMaxMs);
        attempt += 1;
        return Math.round(base * (1 + LINK_TIMINGS.jitter * (random() * 2 - 1)));
    }

    /** Drops the connection and opens another after `delay`, or the next back-off delay. */
    function reconnect(delay: number | null) {
        clearTimer(silenceTimer);
        silenceTimer = null;
        transport.close();
        scheduleConnect(delay);
    }

    function scheduleConnect(delay: number | null) {
        if (stopped()) {
            return;
        }
        actions.setPipelineConnected(false);
        if (everConnected) {
            setState('reconnecting');
        }
        clearTimer(reconnectTimer);
        reconnectTimer = timers.setTimeout(connect, delay ?? backoffDelay());
    }

    function enterVersionMismatch(reason: ProtocolCloseReasonType | null) {
        clearTimer(silenceTimer);
        clearTimer(reconnectTimer);
        silenceTimer = null;
        reconnectTimer = null;
        transport.close();
        actions.setPipelineConnected(false);
        setState('versionMismatch');
        actions.onProtocolMismatch(reason);
    }

    function stop(after?: () => void) {
        clearTimer(silenceTimer);
        clearTimer(reconnectTimer);
        silenceTimer = null;
        reconnectTimer = null;
        transport.close();
        actions.setPipelineConnected(false);
        setState('stopped');
        after?.();
    }

    function onClose(code: number, reason: string) {
        clearTimer(silenceTimer);
        silenceTimer = null;
        if (stopped()) {
            return;
        }
        switch (code) {
            case CLOSE_CODES.protocol:
                enterVersionMismatch(parseReason(reason));
                return;
            case CLOSE_CODES.sessionEnded:
                stop(() => actions.onSessionEnded());
                return;
            case CLOSE_CODES.replaced:
                // A newer connection with this client's id took over: this one is not the newest.
                log.warn('Sync channel taken over by a newer connection with the same client id; stopping');
                stop();
                return;
            default:
                scheduleConnect(null);
        }
    }

    function catchUp() {
        Promise.resolve()
            .then(() => actions.interimCatchUp())
            .catch((err) => log.error('Catch-up after a sync gap failed', err));
    }

    function onHello(hello: Record<string, any>) {
        if (hello.protocol !== PROTOCOL) {
            enterVersionMismatch({
                client: hello.protocol < PROTOCOL ? 'newer' : 'older',
                serverVersion: hello.serverVersion
            });
            return;
        }
        const firstConnection = !everConnected;
        everConnected = true;
        attempt = 0;
        epoch = hello.epoch;
        if (!hello.resumed) {
            lastSeq = hello.seq;
        }
        setState('connected');
        actions.setPipelineConnected(true);
        // The first connection needs nothing: the sign-in loads the state.
        if (!hello.resumed && !firstConnection) {
            catchUp();
        }
    }

    function dispatch(message: Record<string, any>) {
        switch (message.t) {
            case 'vrc':
                actions.applyVrcFrame(message.raw);
                break;
            case 'config':
                if (message.by !== clientId) actions.applyConfig(message as any);
                break;
            case 'observed':
                if (message.by !== clientId) actions.applyObserved(message as any);
                break;
            case 'notification':
                actions.applyNotification(message.json);
                break;
            case 'notice':
                actions.applyNotice(message as any);
                break;
            default:
                // `row` and `changed` have no action yet: the server does not send them.
                break;
        }
    }

    function onMessage(text: string) {
        if (stopped()) {
            return;
        }
        armSilence();
        let message: Record<string, any>;
        try {
            message = JSON.parse(text);
        } catch {
            log.error('Sync message is not JSON; ignored');
            transport.ack(text.length);
            return;
        }
        if (parseServerMessage) {
            const result = parseServerMessage(message);
            if (!result.success) {
                log.error('Sync message does not match its schema; ignored', result.error);
                transport.ack(text.length);
                return;
            }
        }
        try {
            if (message.t === 'hello') {
                onHello(message);
            } else if (message.t === 'hb') {
                if (message.seq !== lastSeq) {
                    log.warn('Sync heartbeat shows missed messages; reconnecting to fetch them');
                    reconnect(0);
                }
            } else if (message.t === 'resync') {
                catchUp();
            } else if (REPLICATED.has(message.t)) {
                if (message.seq <= lastSeq) {
                    // Already applied.
                } else if (message.seq !== lastSeq + 1) {
                    log.warn('Sync message out of sequence; reconnecting to fetch what was missed');
                    reconnect(0);
                } else {
                    lastSeq = message.seq;
                    dispatch(message);
                }
            }
        } finally {
            transport.ack(text.length);
        }
    }

    async function start() {
        if (started) {
            return;
        }
        started = true;
        actions.onStateChange(state);
        if (validate) {
            // Loaded only here, so production bundles leave the schemas out of the link's chunk.
            const { ServerMessage } = await import('../protocol/messages.ts');
            parseServerMessage = (value) => ServerMessage.safeParse(value);
        }
        connect();
    }

    /** Reconnects now if the link is waiting to, as when the browser comes back online. */
    function nudge() {
        if (reconnectTimer !== null) {
            clearTimer(reconnectTimer);
            attempt = 0;
            connect();
        }
    }

    /** Asks for a catch-up from outside the channel, such as when the stand-in had to drop held frames. */
    function requestCatchUp() {
        catchUp();
    }

    async function rpc(target: RpcTarget, method: string, args: unknown[] = []): Promise<any> {
        if (state === 'versionMismatch') {
            throw new Error('versionMismatch: this client and the server speak different protocols');
        }
        const body = JSON.stringify({ target, method, args }, rpcReplacer);
        const result = await transport.rpc(
            body,
            { 'X-Vrcx-Client': clientId },
            { timeoutMs: LINK_TIMINGS.rpcTimeoutMs }
        );
        if (result.kind === 'refused') {
            throw new Error(`Could not reach the VRCX server for ${target}.${method}`);
        }
        if (result.kind === 'unknown') {
            throw new Error(`Lost the VRCX server's answer to ${target}.${method}: ${result.error}`);
        }
        if (result.status === 401) {
            throw new Error('Not authenticated with the VRCX server');
        }
        if (result.status === 413) {
            throw new Error(`RPC request too large: ${target}.${method}`);
        }
        let reply: { ok?: boolean; result?: unknown; error?: string };
        try {
            reply = JSON.parse(result.body);
        } catch {
            throw new Error(`RPC ${target}.${method} answered ${result.status} without JSON`);
        }
        if (!reply?.ok) {
            throw new Error(reply?.error ?? 'RPC call failed');
        }
        return decodeRpcValue(reply.result);
    }

    return {
        start,
        nudge,
        requestCatchUp,
        rpc,
        stop: () => stop(),
        get state() {
            return state;
        },
        get lastSeq() {
            return lastSeq;
        },
        get epoch() {
            return epoch;
        }
    };
}
