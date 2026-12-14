/**
 * The client's end of the sync channel (docs/architecture/sync-channel.md):
 * one connection to `/api/sync` that resumes after a short drop, notices a
 * gap itself, and hands each message to the action that applies it. Both
 * clients use it, each with its own transport and actions.
 *
 * The link owns the order of things: connect, resume or resync, dispatch,
 * reconnect with back-off. Every call into upstream is an action the client
 * passed in, so nothing here imports upstream.
 */
import type { ProtocolCloseReasonType } from '../protocol/messages.ts';
import { CLOSE_CODES, PROTOCOL } from '../protocol/version.ts';
import type { LinkActions, LinkState } from './actions.ts';
import { createResync } from './resync.ts';
import { createLinkRpc, type RpcTarget } from './rpc.ts';
import type { LinkTransport } from './transport.ts';

export type { RpcTarget };

/** Messages that carry a `seq`; the link checks each is the one after the last. */
const REPLICATED = new Set(['vrc', 'observed', 'row', 'changed', 'notification', 'notice', 'config']);

export const LINK_TIMINGS = {
    /** Reconnect when nothing at all has arrived for this long (the server sends a heartbeat after 15 s). */
    silenceMs: 45_000,
    backoffFirstMs: 1_000,
    backoffMaxMs: 10_000,
    /** Each back-off delay is moved by up to this fraction either way, so clients do not reconnect in step. */
    jitter: 0.2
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

export type Link = ReturnType<typeof createLink>;

export function createLink({
    transport,
    actions,
    clientId,
    validate = false,
    timers = defaultTimers,
    random = Math.random,
    now,
    log = console,
    debugState = () => ({})
}: {
    transport: LinkTransport;
    actions: LinkActions;
    clientId: string;
    /** Development builds check every frame against the message schemas. */
    validate?: boolean;
    timers?: LinkTimers;
    random?: () => number;
    /** The wall clock the RPC's kept ids are aged by. */
    now?: () => number;
    log?: Pick<Console, 'error' | 'warn'>;
    /** What the client adds to the link's debug state, such as the row router's counters. */
    debugState?: () => Record<string, unknown>;
}) {
    let state: LinkState = 'connecting';
    let epoch: string | null = null;
    let lastSeq = 0;
    let everConnected = false;
    let attempt = 0;
    /** A gap or silence reconnect has been tried at once; the next waits for the back-off. */
    let immediateRetryUsed = false;
    let started = false;
    let reconnectTimer: unknown = null;
    let silenceTimer: unknown = null;
    let parseServerMessage: ((value: unknown) => { success: boolean; error?: unknown }) | null = null;
    const resync = createResync({
        actions,
        deliver: (message) => dispatch(message),
        position: () => ({ epoch, seq: lastSeq }),
        timers,
        random,
        log
    });
    const rpcEngine = createLinkRpc({
        transport,
        clientId,
        toast: (level, text) => actions.toast(level, text),
        state: () => state,
        timers,
        now,
        log
    });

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
            reconnectForMissed();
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

    /**
     * Reconnects to fetch what a gap or a silence lost: at once the first
     * time, then through the back-off, so a gap that recurs cannot loop.
     */
    function reconnectForMissed() {
        const delay = immediateRetryUsed ? null : 0;
        immediateRetryUsed = true;
        reconnect(delay);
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
        resync.stop();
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
        resync.stop();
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
                // The transport reports only its current socket, so a newer connection is not this tab's:
                // this tab is not the newest, and stops.
                log.warn('Sync channel taken over by a newer connection with the same client id; stopping');
                stop(() =>
                    actions.toast(
                        'warning',
                        'This page was disconnected from the VRCX server by a newer one. Reload it to reconnect.'
                    )
                );
                return;
            case CLOSE_CODES.accountSwitched:
                // The server rotated its epoch; reconnecting with the old one is answered `resumed: false`.
                log.warn('Sync channel closed: the server changed account; reconnecting to rebuild');
                scheduleConnect(0);
                return;
            default:
                scheduleConnect(null);
        }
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
        // After a gap retry the back-off carries on until messages arrive in order again.
        if (!immediateRetryUsed) {
            attempt = 0;
        }
        epoch = hello.epoch;
        if (!hello.resumed) {
            lastSeq = hello.seq;
        }
        setState('connected');
        actions.setPipelineConnected(true);
        // Changes whose outcome was unknown when their retries ran out are settled now the server is back.
        rpcEngine.onConnected();
        // A first connection before sign-in needs nothing: the sign-in loads the state.
        if (!hello.resumed && (!firstConnection || actions.isSignedIn())) {
            resync.start();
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
            case 'row':
                actions.applyRow(message as any);
                break;
            case 'changed':
                actions.applyChanged(message as any);
                break;
            default:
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
                if (message.seq === lastSeq) {
                    inOrder();
                } else {
                    log.warn('Sync heartbeat shows missed messages; reconnecting to fetch them');
                    reconnectForMissed();
                }
            } else if (REPLICATED.has(message.t)) {
                if (message.seq <= lastSeq) {
                    // Already applied.
                } else if (message.seq !== lastSeq + 1) {
                    log.warn('Sync message out of sequence; reconnecting to fetch what was missed');
                    reconnectForMissed();
                } else {
                    inOrder();
                    lastSeq = message.seq;
                    if (!resync.hold(message, text.length)) {
                        dispatch(message);
                    }
                }
            }
        } finally {
            transport.ack(text.length);
        }
    }

    /** Messages arrive in order again: the next gap may retry at once. */
    function inOrder() {
        if (immediateRetryUsed) {
            immediateRetryUsed = false;
            attempt = 0;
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

    /** Asks for a resync from outside the channel, such as when the stand-in had to drop held frames. */
    function requestResync() {
        resync.start();
    }

    /**
     * One RPC, with a request id and retries (`rpc.ts`). Refused at once once the link has stopped.
     *
     * @param extra Fields of the request beside its arguments: `base`, the version a whole-value setting was read at
     * @throws An error with the reply's `code`, and `current` with `staleBase`, when the server gave them
     */
    function rpc(target: RpcTarget, method: string, args: unknown[] = [], extra: { base?: number } = {}): Promise<any> {
        return rpcEngine.call(target, method, args, extra);
    }

    return {
        start,
        nudge,
        requestResync,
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
        },
        debugState: () => ({ state, epoch, lastSeq, ...debugState() })
    };
}
