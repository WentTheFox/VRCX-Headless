/**
 * Starts a headless client against a server under test: logs in as that
 * client would (a session cookie for the web page, a bearer token for the
 * desktop's main process), then forks `main.ts` with the client's preload.
 */
import type { PageRpcCall } from './main.ts';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { decodeRpcValue } from '../../../../shared/protocol/codec.ts';
import { generateTotpCode } from '../../../src/totp.ts';
import { clientEnv, repoRoot } from '../launcher.ts';
import { connect, waitFor, type HarnessServer } from '../scripted-client.ts';
import type { ClientRecord } from './recorder.ts';
import type { SyncCommand } from './main.ts';

export type HeadlessClientKind = 'web' | 'desktop';

export type HeadlessClient = {
    kind: HeadlessClientKind;
    child: ChildProcess;
    /** Everything the client wrote, stdout and stderr interleaved. */
    logs: () => string;
    /** A value from the client, by path from `stores`, `watchState` or `wsState` (`watchState.isLoggedIn`). */
    getState: (path: string) => Promise<any>;
    /** Assigns a value in the client, as typing into a form does (`stores.auth.loginForm.username`). */
    setState: (path: string, value: unknown) => Promise<void>;
    getRecords: () => Promise<ClientRecord[]>;
    /**
     * Calls a function by path from the same roots plus `coordinators.gameLog` and `coordinators.user`
     * (`coordinators.gameLog.addGameLogEntry`).
     */
    callFunction: (path: string, args?: unknown[]) => Promise<any>;
    callAction: (store: string, action: string, args?: unknown[]) => Promise<any>;
    /** The web client only: drops its sync connection, or refuses or allows the next ones. */
    syncControl: (command: SyncCommand) => Promise<void>;
    /** The RPCs the page has sent, oldest first, with the request id each carried. */
    rpcCalls: () => Promise<PageRpcCall[]>;
    /** Holds the reply of every call of an RPC method once the server has answered, until `releaseRpc`. */
    holdRpc: (method: string) => Promise<void>;
    /** How many replies of `method` are held now. */
    heldRpc: (method: string) => Promise<number>;
    releaseRpc: (method: string) => Promise<void>;
    /** The next call of `method` reaches the server, but its reply is lost: the page sees a failed fetch. */
    dropRpcReply: (method: string) => Promise<void>;
    /** Moves the page's clock on by `ms`, as a machine left asleep does. */
    advanceClock: (ms: number) => Promise<void>;
    waitForState: (path: string, predicate: (value: any) => boolean, timeoutMs?: number) => Promise<any>;
    stop: () => Promise<void>;
};

const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));
const PRELOAD = new URL('./register.mts', import.meta.url).href;

/** The desktop's main process logs in on the bearer route. */
async function desktopToken(server: HarnessServer): Promise<string> {
    const response = await fetch(new URL('/api/login', server.origin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: generateTotpCode(server.totpSecret) })
    });
    const body = await response.json();
    if (!response.ok || typeof body.token !== 'string') {
        throw new Error(`Desktop login refused: ${response.status} ${JSON.stringify(body)}`);
    }
    return body.token;
}

/**
 * Resolves on the client's `ready` message. On a timeout it kills the client
 * and rejects only once it has exited, since the caller gets no handle to
 * stop it with.
 */
export function waitUntilLoaded(
    child: ChildProcess,
    exited: Promise<number | null>,
    timeoutMs: number,
    logs: () => string
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        child.on('message', (message: any) => {
            if (message?.ready) {
                clearTimeout(timer);
                resolve();
            }
        });
        void exited.then((code) => {
            clearTimeout(timer);
            reject(
                new Error(
                    timedOut
                        ? `The headless client did not load in ${timeoutMs} ms\n${logs()}`
                        : `The headless client exited (${code}) while loading\n${logs()}`
                )
            );
        });
    });
}

export async function startHeadlessClient(
    server: HarnessServer,
    { kind = 'web', timeoutMs = 120_000 }: { kind?: HeadlessClientKind; timeoutMs?: number } = {}
): Promise<HeadlessClient> {
    const session = kind === 'desktop' ? await desktopToken(server) : (await connect(server)).cookie;
    const child = fork(MAIN, [], {
        cwd: repoRoot,
        execArgv: [
            '--disable-warning=ExperimentalWarning',
            // The client builds' alias maps sit outside any package with a module type.
            '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
            '--import',
            PRELOAD
        ],
        env: clientEnv({
            VRCX_HEADLESS_CLIENT: kind,
            VRCX_HEADLESS_SERVER_ORIGIN: server.origin,
            VRCX_HEADLESS_SESSION: session
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

    let nextId = 1;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (err: Error) => void }>();
    child.on('message', (message: any) => {
        const waiter = pending.get(message?.id);
        if (!waiter) {
            return;
        }
        pending.delete(message.id);
        if (message.ok) {
            waiter.resolve(decodeRpcValue(message.result));
        } else {
            waiter.reject(new Error(message.error));
        }
    });
    void exited.then((code) => {
        for (const waiter of pending.values()) {
            waiter.reject(new Error(`The headless client exited (${code})\n${output}`));
        }
        pending.clear();
    });

    await waitUntilLoaded(child, exited, timeoutMs, () => output);

    const ask = (op: string, args: unknown[]) =>
        new Promise<any>((resolve, reject) => {
            const id = nextId++;
            pending.set(id, { resolve, reject });
            child.send({ id, op, args });
        });

    const getState = (path: string) => ask('getState', [path]);

    return {
        kind,
        child,
        logs: () => output,
        getState,
        getRecords: () => ask('getRecords', []),
        setState: (path, value) => ask('setState', [path, value]),
        callFunction: (path, args = []) => ask('callFunction', [path, args]),
        callAction: (store, action, args = []) => ask('callAction', [store, action, args]),
        syncControl: (command) => ask('syncControl', [command]),
        rpcCalls: () => ask('rpcCalls', []),
        holdRpc: (method) => ask('holdRpc', [method]),
        heldRpc: (method) => ask('heldRpc', [method]),
        releaseRpc: (method) => ask('releaseRpc', [method]),
        dropRpcReply: (method) => ask('dropRpcReply', [method]),
        advanceClock: (ms) => ask('advanceClock', [ms]),
        async waitForState(path, predicate, waitMs = 30_000) {
            let value: any;
            await waitFor(async () => predicate((value = await getState(path))), waitMs);
            return value;
        },
        async stop() {
            if (child.exitCode === null && child.signalCode === null) {
                child.kill();
            }
            await exited;
        }
    };
}
