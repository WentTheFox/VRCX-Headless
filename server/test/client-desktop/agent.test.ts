/**
 * The headless desktop agent (Phase 1): its stored-session refresh, the real
 * device reader/sender/outbox running over the agent's HTTP transport, the
 * optional custom-CA relaunch and the native loader's paths.
 */
import { EventEmitter } from 'node:events';
import fs, { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { startDesktopAgent } from '../../../client-desktop/agent/agent.ts';
import {
    customCaCertPath,
    needsCustomCaRelaunch,
    relaunchWithCustomCa
} from '../../../client-desktop/agent/customCa.ts';
import {
    defaultAppPath,
    defaultAssemblyPath,
    getRid,
    loadNativeRuntime,
    readAppVersion
} from '../../../client-desktop/agent/native.ts';
import { connectDefaultServer } from '../../../client-desktop/agent/session.ts';

type Received = { path: string; auth: string | undefined; body: any };

function storageOf(initial: Record<string, string>) {
    const values = new Map(Object.entries(initial));
    return {
        values,
        saves: 0,
        Get: (key: string) => values.get(key) ?? '',
        Set: (key: string, value: string) => void values.set(key, value),
        Save() {
            this.saves += 1;
        }
    };
}

async function startServer(handler: (req: Received, res: http.ServerResponse) => void) {
    const requests: Received[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = null;
            try {
                body = text ? JSON.parse(text) : null;
            } catch {
                body = text;
            }
            const received = { path: req.url ?? '', auth: req.headers.authorization, body };
            requests.push(received);
            handler(received, res);
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as { port: number };
    return {
        origin: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve()))
    };
}

async function waitFor<T>(check: () => T | Promise<T>, timeoutMs = 5000): Promise<NonNullable<T>> {
    const deadline = Date.now() + timeoutMs;
    let last: T | undefined;
    while (Date.now() < deadline) {
        last = await check();
        if (last) {
            return last;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out after ${timeoutMs} ms; last value: ${JSON.stringify(last)}`);
}

let cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

describe('the headless agent session', () => {
    it('refreshes the default server token, migrates the legacy keys and leaves other servers alone', async () => {
        const raw = await startServer((req, res) => {
            res.writeHead(req.path === '/api/session/refresh' ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, token: 'token-2' }));
        });
        cleanups.push(() => raw.close());
        const storage = storageOf({
            VRCX_Servers: JSON.stringify([
                { url: 'https://not-default.example', token: 'keep-me', label: 'other', isDefault: false },
                { url: raw.origin, token: 'token-1', label: raw.origin, isDefault: true }
            ])
        });
        const result = await connectDefaultServer(storage);
        expect(result).toEqual({ ok: true, server: { url: raw.origin, token: 'token-2' } });
        const refresh = raw.requests.find((request) => request.path === '/api/session/refresh');
        expect(refresh?.auth).toBe('Bearer token-1');
        const stored = JSON.parse(storage.values.get('VRCX_Servers'));
        expect(stored[0]).toMatchObject({ url: 'https://not-default.example', token: 'keep-me' });
        expect(stored[1]).toMatchObject({ url: raw.origin, token: 'token-2', isDefault: true });
        expect(storage.saves).toBe(1);

        // The old flat keys still migrate into the list on first read.
        const legacy = storageOf({
            VRCX_ServerUrl: raw.origin,
            VRCX_ServerToken: 'token-1'
        });
        expect(await connectDefaultServer(legacy)).toMatchObject({ ok: true, server: { token: 'token-2' } });
        expect(JSON.parse(legacy.values.get('VRCX_Servers'))).toEqual([
            { url: raw.origin, token: 'token-2', label: new URL(raw.origin).host, isDefault: true }
        ]);
    });

    it('retries a server that is not ready, and reports a refused stored session at once', async () => {
        let attempts = 0;
        const raw = await startServer((_req, res) => {
            attempts += 1;
            res.writeHead(attempts === 1 ? 503 : 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(attempts === 1 ? {} : { ok: true, token: 'token-2' }));
        });
        cleanups.push(() => raw.close());
        const storage = storageOf({
            VRCX_Servers: JSON.stringify([{ url: raw.origin, token: 'token-1', isDefault: true }])
        });
        const sleeps: number[] = [];
        expect(
            await connectDefaultServer(storage, {
                retryDelays: [1234],
                sleep: async (ms) => {
                    sleeps.push(ms);
                }
            })
        ).toEqual({ ok: true, server: { url: raw.origin, token: 'token-2' } });
        expect(attempts).toBe(2);
        expect(sleeps).toEqual([1234]);

        const refused = await startServer((_req, res) => {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'bad token' }));
        });
        cleanups.push(() => refused.close());
        const refusedStorage = storageOf({
            VRCX_Servers: JSON.stringify([{ url: refused.origin, token: 'old', isDefault: true }])
        });
        const result = await connectDefaultServer(refusedStorage, {
            retryDelays: [1000],
            sleep: async () => {
                throw new Error('must not retry a refusal');
            }
        });
        expect(result).toEqual({ ok: false, error: 'bad token' });
        expect(refused.requests).toHaveLength(1);
        expect(JSON.parse(refusedStorage.values.get('VRCX_Servers'))[0].token).toBe('old');
    });

    it('reports having no paired server, or a paired server with no session token', async () => {
        expect(await connectDefaultServer(storageOf({}))).toEqual({
            ok: false,
            error: 'No server is paired on this machine.'
        });
        expect(
            await connectDefaultServer(
                storageOf({ VRCX_Servers: JSON.stringify([{ url: 'http://127.0.0.1:1', token: '', isDefault: true }]) })
            )
        ).toEqual({
            ok: false,
            error: 'The default server has no stored session.'
        });
    });

    it('reports an unreachable server after the retry budget', async () => {
        const storage = storageOf({
            VRCX_Servers: JSON.stringify([{ url: 'http://127.0.0.1:65534', token: 'old', isDefault: true }])
        });
        const result = await connectDefaultServer(storage, {
            retryDelays: [1],
            sleep: async () => {}
        });
        expect(result.ok).toBe(false);
        expect(result.error).toMatch(/Connection refused|fetch failed/);
    });
});

describe('the headless desktop agent', () => {
    it('runs the real reader, outbox and sender against a server, ticking game state and storing log lines', async () => {
        const dataDir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-agent-'));
        cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
        const cursor = new Date(Date.now() - 60_000).toISOString();
        let lastN = 0;
        const batches: any[] = [];
        const raw = await startServer((req, res) => {
            if (req.path === '/api/session/refresh') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, token: 'token-2' }));
                return;
            }
            if (req.path === '/api/device/hello') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ seat: true, cursor, lastN, nextN: lastN + 1 }));
                return;
            }
            if (req.path === '/api/device/events') {
                batches.push(req.body);
                const events = req.body.events as any[];
                const acked = events.length > 0 ? events[events.length - 1].n : Math.max(0, req.body.first - 1);
                lastN = Math.max(lastN, acked);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ acked }));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        cleanups.push(() => raw.close());

        const storage = storageOf({
            VRCX_Servers: JSON.stringify([{ url: raw.origin, token: 'token-1', isDefault: true }])
        });
        const session = await connectDefaultServer(storage);
        if (!session.ok) {
            throw new Error(session.error);
        }

        const game = { running: false, vr: false };
        const logLine = ['output_log.txt', new Date().toISOString(), 'location', 'wrld_agent:1', 'wrld_agent'];
        let tillDate = '';
        let pending: string[][] = [];
        const native = {
            async SetDateTill(date: string) {
                tillDate = date;
                pending = [logLine];
            },
            async Reset() {
                if (tillDate) {
                    pending = [logLine];
                }
            },
            async Get() {
                const items = pending;
                pending = [];
                return items;
            },
            async GetLogLines(): Promise<string[]> {
                return [];
            },
            async GetNotificationLog(): Promise<string[][]> {
                return [];
            }
        };
        const agent = await startDesktopAgent({
            server: session.server,
            storage,
            native,
            game: {
                IsGameRunning: () => game.running,
                IsSteamVRRunning: () => game.vr
            },
            dataPath: () => dataDir,
            platform: () => 'linux',
            hostname: () => 'Agent-PC',
            tickIntervalMs: 25,
            sleep: async () => {},
            log: () => {}
        });
        cleanups.push(() => agent.stop());

        const hello = await waitFor(() =>
            raw.requests.find((request) => request.path === '/api/device/hello' && request.body)
        );
        expect(hello.auth).toBe('Bearer token-2');
        expect(hello.body).toMatchObject({
            name: 'Agent-PC',
            platform: 'linux',
            gameRunning: false,
            steamVRRunning: false
        });

        const sent = await waitFor(() => {
            const all = batches.flatMap((batch) => batch.events);
            const hasLine = all.some((event) => event.kind === 'log' && event.item[3] === 'wrld_agent:1');
            const hasInitial = all.some((event) => event.kind === 'state' && event.initial === true);
            return hasLine && hasInitial ? all : null;
        });
        expect(sent).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ kind: 'log', replay: true, item: logLine }),
                expect.objectContaining({ kind: 'state', initial: true, gameRunning: false })
            ])
        );

        game.running = true;
        await waitFor(() =>
            batches
                .flatMap((batch) => batch.events)
                .find((event) => event.kind === 'state' && event.initial === false && event.gameRunning === true)
        );
        for (const batch of batches) {
            expect(batch.deviceId).toMatch(/^[0-9a-f-]{36}$/i);
            expect(batch.stream).toEqual(expect.any(String));
        }

        // The outbox and identity live in VRCX.json / the device-outbox folder, as Electron's do.
        expect(storage.values.get('VRCX_DeviceId')).toMatch(/^[0-9a-f-]{36}$/i);
        const streams = JSON.parse(storage.values.get('VRCX_DeviceStreams'));
        expect(streams[Object.keys(streams)[0]]).toEqual(expect.any(String));
        const outboxFolders = readdirSync(path.join(dataDir, 'device-outbox'));
        expect(outboxFolders).toHaveLength(1);
        expect(readdirSync(path.join(dataDir, 'device-outbox', outboxFolders[0]))[0]).toMatch(/^\d{8}\.seg$/);
    });
});

describe('the headless agent custom CA', () => {
    it('asks for one relaunch when the imported CA is present but not in the process environment', () => {
        const caPath = customCaCertPath('/config/VRCX');
        expect(caPath).toBe(path.join('/config/VRCX', 'custom-ca.pem'));
        expect(needsCustomCaRelaunch(caPath, {}, () => true)).toBe(true);
        expect(needsCustomCaRelaunch(caPath, { NODE_EXTRA_CA_CERTS: caPath }, () => true)).toBe(false);
        expect(needsCustomCaRelaunch(caPath, {}, () => false)).toBe(false);
    });

    it('re-runs the same script with the CA in the environment and forwards the exit code', async () => {
        let spawned: any = null;
        const child = new EventEmitter();
        const code = relaunchWithCustomCa('/config/custom-ca.pem', {
            execPath: '/usr/bin/node',
            execArgv: ['--disable-warning=ExperimentalWarning'],
            argv: ['client-desktop/agent/main.mts', '--flag'],
            env: { PATH: '/bin' },
            spawnImpl: ((command: string, args: readonly string[], options: any) => {
                spawned = { command, args, options };
                setImmediate(() => child.emit('exit', 7, null));
                return child;
            }) as any
        });
        expect(await code).toBe(7);
        expect(spawned.command).toBe('/usr/bin/node');
        expect(spawned.args).toEqual([
            '--disable-warning=ExperimentalWarning',
            'client-desktop/agent/main.mts',
            '--flag'
        ]);
        expect(spawned.options.env.NODE_EXTRA_CA_CERTS).toBe('/config/custom-ca.pem');
        expect(spawned.options.env.PATH).toBe('/bin');
        expect(spawned.options.stdio).toBe('inherit');

        const failedChild = new EventEmitter();
        const failed = relaunchWithCustomCa('/config/custom-ca.pem', {
            spawnImpl: (() => {
                setImmediate(() => failedChild.emit('error', new Error('no such binary')));
                return failedChild;
            }) as any
        });
        expect(await failed).toBe(1);
    });
});

describe('the headless agent native loader', () => {
    it('uses the same RID and build paths as Electron', () => {
        expect(getRid('linux', 'x64')).toBe('linux-x64');
        expect(getRid('win32', 'arm64')).toBe('win-arm64');
        expect(getRid('darwin', 'arm64')).toBe('osx-arm64');
        const root = path.resolve('/repo');
        expect(defaultAssemblyPath(root, 'linux-x64')).toBe(
            path.join(root, 'vrcx', 'build', 'Electron', 'linux-x64', 'VRCX-Headless.cjs')
        );
    });

    it('explains how to build the .NET backend when the assembly is missing', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-native-'));
        cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
        expect(() => loadNativeRuntime({ appPath: dir, rid: 'linux-x64' })).toThrow(/The \.NET backend was not found/);
    });

    it('loads the assembly and initialises the native objects in Electron’s order, without SQLite or WebApi', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'vrcx-native-'));
        const previousDotnetRoot = process.env.DOTNET_ROOT;
        cleanups.push(() => {
            if (previousDotnetRoot === undefined) {
                delete process.env.DOTNET_ROOT;
            } else {
                process.env.DOTNET_ROOT = previousDotnetRoot;
            }
            fs.rmSync(dir, { recursive: true, force: true });
        });
        fs.mkdirSync(path.join(dir, 'vrcx'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'vrcx', 'package.json'), JSON.stringify({ version: '1.2.3' }));
        const assemblyPath = path.join(dir, 'VRCX-Headless.cjs');
        fs.writeFileSync(assemblyPath, 'module.exports = {};\n');
        const interopApiPath = path.join(dir, 'InteropApi.js');
        fs.writeFileSync(
            interopApiPath,
            `module.exports = class {
                constructor() {}
                getDotNetObject(name) {
                    globalThis.__nativeCalls.push(name);
                    return new Proxy({}, { get(_, method) {
                        if (typeof method !== 'string') return undefined;
                        return (...args) => {
                            globalThis.__nativeCalls.push(name + '.' + method);
                            if (name === 'ProgramElectron' && method === 'PreInit') {
                                globalThis.__preInit = args;
                            }
                            return name === 'VRCXStorage' && method === 'Get' ? '' : undefined;
                        };
                    } });
                }
                callMethod() {}
            };`
        );
        const calls: string[] = [];
        (globalThis as any).__nativeCalls = calls;
        const runtime = loadNativeRuntime({
            appPath: dir,
            assemblyPath,
            interopApiPath,
            dotnetRoot: dir,
            version: 'VRCX Headless test',
            args: ['--flag']
        });
        expect(calls).toEqual([
            'ProgramElectron',
            'ProgramElectron.PreInit',
            'VRCXStorage',
            'VRCXStorage.Load',
            'ProgramElectron.Init',
            'AppApiElectron',
            'AppApiElectron.Init',
            'Discord',
            'Discord.Init',
            'LogWatcher',
            'LogWatcher.Init',
            'SystemMonitorElectron',
            'SystemMonitorElectron.Init',
            'AppApiVrElectron',
            'AppApiVrElectron.Init'
        ]);
        expect((globalThis as any).__preInit).toEqual(['VRCX Headless test', ['--flag']]);
        expect(calls).not.toContain('SQLite');
        expect(calls).not.toContain('WebApi');
        expect(process.env.DOTNET_ROOT).toBe(dir);
        expect(runtime.storage).toBeTruthy();
        expect(readAppVersion(dir)).toBe('VRCX Headless 1.2.3');
        expect(readAppVersion(path.join(dir, 'missing'))).toBe('VRCX Headless Agent');
        expect(defaultAppPath()).toContain('VRCX-Headless');
        delete (globalThis as any).__nativeCalls;
        delete (globalThis as any).__preInit;
    });
});
