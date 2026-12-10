/**
 * A transport and actions that record what the link does, for the link's
 * tests. The transport's server side is driven by hand: `hello`, `send`,
 * `closeFromServer`.
 */
import { vi } from 'vitest';

import type { LinkActions } from '../../../shared/link/actions.ts';
import type { RpcTransportResult, TransportHandlers } from '../../../shared/link/transport.ts';
import { PROTOCOL } from '../../../shared/protocol/version.ts';

export class FakeTransport {
    opens: URLSearchParams[] = [];
    closes: (number | undefined)[] = [];
    acked = 0;
    handlers: TransportHandlers | null = null;
    rpcCalls: { body: string; headers: Record<string, string> }[] = [];
    rpcResult: RpcTransportResult = { kind: 'reply', status: 200, body: '{"ok":true,"result":1}' };

    open = (query: string, handlers: TransportHandlers) => {
        this.opens.push(new URLSearchParams(query));
        this.handlers = handlers;
        handlers.open();
    };

    close = (code?: number) => {
        this.closes.push(code);
        this.handlers = null;
    };

    ack = (bytes: number) => {
        this.acked += bytes;
    };

    rpc = async (body: string, headers: Record<string, string>) => {
        this.rpcCalls.push({ body, headers });
        return this.rpcResult;
    };

    get lastQuery() {
        return this.opens.at(-1);
    }

    send(message: unknown) {
        this.handlers?.message(typeof message === 'string' ? message : JSON.stringify(message));
    }

    hello(fields: Record<string, unknown> = {}) {
        this.send({
            t: 'hello',
            protocol: PROTOCOL,
            serverVersion: '20261114.10',
            epoch: 'epoch-1',
            seq: 0,
            resumed: false,
            server: 'test',
            ...fields
        });
    }

    closeFromServer(code: number, reason = '') {
        const handlers = this.handlers;
        this.handlers = null;
        handlers?.close(code, reason);
    }
}

/**
 * Every action a mock, so a test can read its calls; an override replaces one.
 * The client is not signed in, as before a sign-in: a test of the resync's
 * rebuild signs it in.
 */
export function fakeActions(overrides: Partial<LinkActions> = {}): Record<keyof LinkActions, any> {
    const actions = {
        applyVrcFrame: vi.fn(),
        applyConfig: vi.fn(),
        applyObserved: vi.fn(),
        applyNotification: vi.fn(),
        applyNotice: vi.fn(),
        applyRow: vi.fn(),
        applyChanged: vi.fn(),
        setPipelineConnected: vi.fn(),
        isSignedIn: vi.fn(() => false),
        onStateChange: vi.fn(),
        untilSignInSettled: vi.fn(async () => {}),
        setResyncing: vi.fn(),
        waitForOutbox: vi.fn(async () => {}),
        rereadConfig: vi.fn(async () => {}),
        isGameRunning: vi.fn(async () => false),
        isFriendsLoaded: vi.fn(() => true),
        reloadCurrentUser: vi.fn(async () => {}),
        runInitFriendsListFlow: vi.fn(async () => {}),
        refreshFriends: vi.fn(async () => {}),
        runFriendsListLaterSteps: vi.fn(async () => {}),
        runLoginLoaders: vi.fn(async () => {}),
        loadGroupInstances: vi.fn(async () => {}),
        reloadTable: vi.fn(async () => {}),
        initFriendLogHistoryTable: vi.fn(async () => {}),
        initNotifications: vi.fn(async () => {}),
        toast: vi.fn(),
        onProtocolMismatch: vi.fn(),
        onSessionEnded: vi.fn(),
        ...overrides
    };
    return actions;
}

export const quietLog = { error: vi.fn(), warn: vi.fn() };
