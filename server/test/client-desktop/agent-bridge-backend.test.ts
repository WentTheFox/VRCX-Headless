/**
 * The bridge backend's full surface: native interop conversion, every agent
 * and electron method, session event forwarding, device transport/outbox
 * routes, file/desktop pickers and notifications on each platform's tool.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBridgeBackend, devicePlatform } from '../../../client-desktop/agent/bridge-backend.ts';

const require = createRequire(import.meta.url);
const { serverKey } = require('../../../overlay/src-electron/deviceOutbox.js');

let cleanups: (() => Promise<void> | void)[] = [];
let originalPlatform: PropertyDescriptor | undefined;
let originalPath: string | undefined;
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
    if (originalPlatform) {
        Object.defineProperty(process, 'platform', originalPlatform);
        originalPlatform = undefined;
    }
    if (originalPath !== undefined) {
        process.env.PATH = originalPath;
        originalPath = undefined;
    }
});

function tempRoot(prefix = 'vrcx-backend-') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const dataPath = path.join(root, 'VRCX');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(dataPath, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    return { root, dataPath, bin, caPath: path.join(dataPath, 'custom-ca.pem') };
}

function setPath(dir: string) {
    if (originalPath === undefined) {
        originalPath = process.env.PATH;
    }
    process.env.PATH = dir;
}

function setPlatform(value: string) {
    if (!originalPlatform) {
        originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    }
    Object.defineProperty(process, 'platform', { value, configurable: true });
}

function writeExecutable(dir: string, name: string, body: string) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return file;
}

function makeSession(origin: string) {
    const listeners = new Set<(event: any) => void>();
    const spies = {
        connectToServer: vi.fn(async () => ({ ok: true })),
        oidcConfig: vi.fn(async () => ({ enabled: true, name: 'ID' })),
        oidcDeviceStart: vi.fn(async () => ({ ok: true, deviceCode: 'dev' })),
        connectOidcDevice: vi.fn(async () => ({ ok: true, status: 'ok' })),
        checkTotpSetupNeeded: vi.fn(async () => ({ needed: true, secret: 'S', uri: 'u' })),
        confirmTotpSetup: vi.fn(async () => ({ ok: true })),
        rpc: vi.fn(async () => ({ httpStatus: 200, body: '{}' })),
        getServerUpdateInfo: vi.fn(async () => ({ ok: true, result: {} })),
        getServerHealth: vi.fn(async () => ({ ok: true })),
        listServers: vi.fn(() => []),
        switchServer: vi.fn(async () => ({ ok: true })),
        removeServer: vi.fn(async () => ({ ok: true })),
        logoutServer: vi.fn(async () => ({ ok: true })),
        startSignIn: vi.fn(() => ({ ok: true })),
        takeSignInUrl: vi.fn(() => 'https://signin.example'),
        setDefaultServer: vi.fn(() => ({ ok: true })),
        checkForUpdate: vi.fn(async () => ({ ok: true })),
        syncConnect: vi.fn(),
        syncClose: vi.fn(),
        syncAck: vi.fn()
    };
    const session: any = {
        active: { url: origin, token: 'token-1' },
        reachable: false,
        listeners,
        ...spies,
        onEvent(callback: (event: any) => void) {
            listeners.add(callback);
            return () => listeners.delete(callback);
        },
        getServerStatus() {
            return { url: this.active.url, label: 'Fake', reachable: this.reachable };
        }
    };
    return { session, spies };
}

function makeNative(handler: (className: string, methodName: string, args: unknown[]) => unknown) {
    const calls: any[] = [];
    return {
        calls,
        native: {
            interopApi: {
                callMethod(className: string, methodName: string, args: unknown[]) {
                    calls.push({ className, methodName, args });
                    return handler(className, methodName, args);
                }
            }
        }
    };
}

async function startDeviceServer() {
    const requests: { path: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            requests.push({
                path: req.url ?? '',
                headers: req.headers,
                body: raw ? JSON.parse(raw) : null
            });
            const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
                res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
                res.end(JSON.stringify(body));
            };
            if (req.url === '/api/device/hello') {
                reply(200, { ok: true, echoed: raw ? JSON.parse(raw) : null }, { 'Retry-After': '3' });
            } else if (req.url === '/api/device/events') {
                reply(200, { ok: true });
            } else if (req.url === '/api/device/release-seat') {
                reply(200, { ok: true });
            } else if (req.url === '/api/device/forget') {
                reply(204, {});
            } else {
                reply(404, { error: 'no route' });
            }
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const origin = `http://127.0.0.1:${port}`;
    cleanups.push(async () => {
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
        });
    });
    return { origin, requests };
}

describe('the bridge backend native conversion and dispatch', () => {
    it('converts native interop results to JSON-safe values and reports missing backends', async () => {
        const { dataPath, caPath } = tempRoot();
        const { session } = makeSession('http://127.0.0.1:1');
        const circular: any = { a: 1 };
        circular.self = circular;
        const withBigInt = { a: 1n, nested: [undefined, 2n] };
        const deep: any = { leaf: 1n };
        let cursor = deep;
        for (let i = 0; i < 15; i++) {
            cursor.next = { leaf: 1n };
            cursor = cursor.next;
        }
        const results: Record<string, unknown> = {
            primitives: null,
            string: 'text',
            number: 7,
            boolean: true,
            bigint: 12n,
            fn: () => {},
            sym: Symbol('s'),
            bytes: new Uint8Array([1, 2, 3]),
            buffer: new Uint8Array([4, 5]).buffer,
            array: [1n, 'x', Uint8Array.from([9])],
            map: new Map<unknown, unknown>([
                ['k', 1n],
                [2, new Set([3n, 'z'])]
            ]),
            set: new Set([1n, 's']),
            date: new Date('2026-01-01T00:00:00Z'),
            circular,
            withBigInt,
            deep,
            throwing: {
                toJSON() {
                    throw new Error('no json');
                },
                value: 1n
            }
        };
        const { native } = makeNative((_className, methodName) => results[methodName]);
        const backend = createBridgeBackend({
            session,
            native: native as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath
        });
        const call = (methodName: string) => backend.invoke('interop.callDotNetMethod', ['AppApi', methodName, []]);

        expect(await call('primitives')).toBeNull();
        expect(await call('missing')).toBeUndefined();
        expect(await call('string')).toBe('text');
        expect(await call('number')).toBe(7);
        expect(await call('boolean')).toBe(true);
        expect(await call('bigint')).toBe('12');
        await expect(call('fn')).resolves.toBeUndefined();
        await expect(call('sym')).resolves.toBeUndefined();
        expect(await call('bytes')).toBe(Buffer.from([1, 2, 3]).toString('base64'));
        expect(await call('buffer')).toBe(Buffer.from([4, 5]).toString('base64'));
        expect(await call('array')).toEqual(['1', 'x', Buffer.from([9]).toString('base64')]);
        expect(await call('map')).toEqual({ k: '1', '2': ['3', 'z'] });
        expect(await call('set')).toEqual(['1', 's']);
        expect(await call('date')).toBe('2026-01-01T00:00:00.000Z');
        expect(await call('circular')).toMatchObject({ a: 1, self: { a: 1 } });
        expect(await call('withBigInt')).toEqual({ a: '1', nested: [undefined, '2'] });
        // Depth beyond the conversion limit is dropped.
        let converted: any = await call('deep');
        let levels = 0;
        while (converted && typeof converted === 'object') {
            levels += 1;
            converted = converted.next;
        }
        expect(levels).toBeGreaterThan(1);
        expect(levels).toBeLessThan(20);
        expect(await call('throwing')).toEqual({ value: '1' });

        const rejecting = makeNative(() => {
            throw new Error('native boom');
        });
        const rejected = createBridgeBackend({
            session,
            native: rejecting.native as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath
        });
        await expect(rejected.invoke('interop.callDotNetMethod', ['AppApi', 'X', []])).rejects.toThrow('native boom');

        const noNative = createBridgeBackend({
            session,
            native: {} as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath
        });
        await expect(noNative.invoke('interop.callDotNetMethod', ['AppApi', 'X', []])).rejects.toThrow(
            'The native backend is not available'
        );
    });

    it('dispatches every agent and electron method, events, CDC and unknown method errors', async () => {
        const { dataPath, caPath } = tempRoot();
        const { session, spies } = makeSession('http://127.0.0.1:1');
        const { native, calls } = makeNative((className, methodName) => {
            if (methodName === 'GetClipboard') {
                return 'clip';
            }
            if (methodName === 'ThrowClipboard') {
                return undefined;
            }
            return `${className}.${methodName}`;
        });
        const connected = vi.fn();
        const restarted = vi.fn();
        const logs: string[] = [];
        const backend = createBridgeBackend({
            session,
            native: native as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath,
            onSessionConnected: connected,
            onRestart: restarted,
            arch: 'arm64',
            platform: () => 'win32',
            log: (message) => logs.push(message)
        });
        expect(devicePlatform()).toBe(
            process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'
        );
        expect(devicePlatform('win32')).toBe('windows');
        expect(devicePlatform('darwin')).toBe('macos');

        const invoke = (method: string, ...args: unknown[]) => backend.invoke(method, args);
        expect(await invoke('agent.connectToServer', 'https://s', '123')).toEqual({ ok: true });
        expect(spies.connectToServer).toHaveBeenCalledWith('https://s', '123');
        expect(await invoke('agent.oidcConfig', 'https://s')).toEqual({ enabled: true, name: 'ID' });
        expect(await invoke('agent.oidcDeviceStart', 'https://s')).toEqual({ ok: true, deviceCode: 'dev' });
        expect(await invoke('agent.oidcDevicePoll', 'https://s', 'dev')).toEqual({ ok: true, status: 'ok' });
        expect(spies.connectOidcDevice).toHaveBeenCalledWith('https://s', 'dev');
        expect(await invoke('agent.checkTotpSetupNeeded', 'https://s')).toEqual({
            ok: true,
            needed: true,
            secret: 'S',
            uri: 'u'
        });
        spies.checkTotpSetupNeeded.mockRejectedValueOnce(new Error('totp down'));
        expect(await invoke('agent.checkTotpSetupNeeded', 'https://s')).toEqual({ ok: false, error: 'totp down' });
        spies.checkTotpSetupNeeded.mockRejectedValueOnce('string failure');
        expect(await invoke('agent.checkTotpSetupNeeded', 'https://s')).toEqual({
            ok: false,
            error: 'string failure'
        });
        expect(await invoke('agent.confirmTotpSetup', 'https://s', 'S', '123')).toEqual({ ok: true });
        expect(await invoke('agent.rpc', '{}', { 'X-Vrcx-Request': '1' }, { timeoutMs: 10 })).toEqual({
            httpStatus: 200,
            body: '{}'
        });
        expect(spies.rpc).toHaveBeenCalledWith('{}', { 'X-Vrcx-Request': '1' }, { timeoutMs: 10 });
        expect(await invoke('agent.getServerUpdateInfo')).toEqual({ ok: true, result: {} });
        expect(await invoke('agent.getServerHealth')).toEqual({ ok: true });
        expect(await invoke('agent.listServers')).toEqual([]);
        expect(await invoke('agent.switchServer', 'https://s')).toEqual({ ok: true });
        expect(await invoke('agent.removeServer', 'https://s')).toEqual({ ok: true });
        expect(await invoke('agent.logoutServer', 'https://s')).toEqual({ ok: true });
        expect(await invoke('agent.signInServer', 'https://s')).toEqual({ ok: true });
        expect(await invoke('agent.takeSignInUrl')).toBe('https://signin.example');
        expect(await invoke('agent.setDefaultServer', 'https://s')).toEqual({ ok: true });
        expect(await invoke('agent.getServerStatus')).toEqual({
            url: 'http://127.0.0.1:1',
            label: 'Fake',
            reachable: false
        });
        expect(await invoke('agent.getLocalUpdateInfo')).toEqual({
            ok: false,
            error: 'Local mode is not available in the lightweight desktop agent.'
        });
        expect(await invoke('agent.checkForUpdate')).toEqual({ ok: true });
        expect(await invoke('agent.restartAgent')).toEqual({ ok: true });
        expect(restarted).toHaveBeenCalledTimes(1);

        const events: any[] = [];
        const off = backend.onEvent((name, data) => events.push({ name, data }));
        expect(await invoke('agent.launchCommand', 'vrchat://launch')).toEqual({ ok: true });
        expect(events).toContainEqual({ name: 'launch-command', data: 'vrchat://launch' });
        backend.onEvent((name) => {
            if (name === 'launch-command') {
                throw new Error('listener failed');
            }
        });
        await invoke('agent.launchCommand', 'second');
        expect(logs).toContain('Bridge event listener failed');

        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: false });
        fs.writeFileSync(caPath, 'x');
        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: true });
        expect(await invoke('agent.removeCaCert')).toEqual({ ok: true });
        expect(await invoke('agent.getCaCertStatus')).toEqual({ imported: false });

        // Session events forward, except sessionConnected which goes to the connect callback.
        const listener = [...(session.listeners as Set<any>)][0];
        listener({ name: 'sync', data: { type: 'message' } });
        expect(events).toContainEqual({ name: 'sync', data: { type: 'message' } });
        listener({ name: 'sessionConnected', data: { url: 'https://connected' } });
        expect(connected).toHaveBeenCalledWith('https://connected');
        listener({ name: 'serverStatusChanged', data: { reachable: false } });

        expect(await invoke('agent.logWatcherGet')).toEqual([]);
        expect(await invoke('agent.logWatcherGetLogLines')).toEqual([]);
        expect(await invoke('agent.logWatcherGetNotificationLog', 'since')).toEqual([]);
        expect(await invoke('agent.logWatcherSetDateTill', 'date')).toBeUndefined();
        expect(await invoke('agent.logWatcherReset')).toBeUndefined();

        await invoke('agent.syncConnect', 'query');
        await invoke('agent.syncClose');
        await invoke('agent.syncAck', 10);
        expect(spies.syncConnect).toHaveBeenCalledWith('query');
        expect(spies.syncClose).toHaveBeenCalled();
        expect(spies.syncAck).toHaveBeenCalledWith(10);

        expect(await invoke('electron.getArch')).toBe('arm64');
        expect(await invoke('electron.getTempAutoAccept')).toEqual({ enabled: false, userIds: [] });
        expect(await invoke('electron.setTempAutoAccept', { enabled: true, userIds: ['usr_a'] })).toEqual({
            enabled: true,
            userIds: ['usr_a']
        });
        expect(await invoke('electron.getClipboardText')).toBe('clip');
        expect(calls.some((call) => call.methodName === 'GetClipboard')).toBe(true);
        const emptyNative = createBridgeBackend({
            session,
            native: {} as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath
        });
        expect(await emptyNative.invoke('electron.getClipboardText', [])).toBe('');
        expect(await invoke('electron.getNoUpdater')).toBe(true);
        expect(await invoke('electron.getCanSelfUpdate')).toBe(false);
        expect(await invoke('electron.setTrayIconNotification', 'red')).toBeUndefined();
        expect(await invoke('electron.flashWindow')).toBeUndefined();
        expect(await invoke('electron.setThemeSource', 'dark')).toBeUndefined();
        await invoke('electron.desktopNotification', 'title', 'body', undefined, true);
        expect(await invoke('electron.restartApp')).toBeUndefined();
        expect(restarted).toHaveBeenCalledTimes(2);

        await expect(invoke('agent.unknown')).rejects.toThrow('Unknown agent method: unknown');
        await expect(invoke('electron.unknown')).rejects.toThrow('Unknown electron method: unknown');
        await expect(invoke('unknown.method')).rejects.toThrow('Unknown bridge method: unknown.method');
        off();
    });
});

describe('the bridge backend device transport', () => {
    it('serves outbox and device routes against the agent session', async () => {
        const { dataPath, caPath } = tempRoot();
        const device = await startDeviceServer();
        const { session } = makeSession(device.origin);
        const backend = createBridgeBackend({
            session,
            native: {} as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath,
            platform: 'linux'
        });
        const events: any[] = [];
        backend.onEvent((name, data) => events.push({ name, data }));
        const invoke = (method: string, ...args: unknown[]) => backend.invoke(method, args);

        const hello = await invoke('agent.deviceHello', { deviceId: 'd1' });
        expect(hello).toEqual({
            httpStatus: 200,
            body: { ok: true, echoed: { deviceId: 'd1', name: os.hostname().slice(0, 64), platform: 'linux' } },
            retryAfter: 3
        });
        expect(device.requests[0].headers.authorization).toBe('Bearer token-1');
        expect(session.reachable).toBe(true);
        expect(events).toContainEqual({
            name: 'serverStatusChanged',
            data: { url: device.origin, label: 'Fake', reachable: true }
        });

        // Already reachable: no duplicate status event.
        const before = events.length;
        expect(await invoke('agent.deviceEvents', { events: [] })).toMatchObject({ httpStatus: 200 });
        expect(events.length).toBe(before);
        expect(await invoke('agent.releaseSeat', {})).toMatchObject({ httpStatus: 200 });
        expect(await invoke('agent.forgetDevice', {})).toEqual({ httpStatus: 204, body: null, retryAfter: null });

        const key = serverKey(device.origin);
        const initial: any = await invoke('agent.outboxRead');
        expect(initial).toMatchObject({ key, segments: [] });
        const first = { t: 's', s: 'one', value: 1 };
        const second = { t: 'e', s: 'two', value: 2 };
        await invoke('agent.outboxAppend', key, first, true);
        await invoke('agent.outboxAppend', key, second, false);
        const readBack: any = await invoke('agent.outboxRead');
        expect(readBack.key).toBe(key);
        expect(readBack.segments.flatMap((segment: any) => segment.records)).toEqual([first, second]);
        await invoke('agent.outboxTrim', key, [readBack.segments[0].seq]);
        expect(((await invoke('agent.outboxRead')) as any).segments).toEqual([]);
        await expect(invoke('agent.outboxAppend', 'other-key', first, false)).rejects.toThrow(
            "Not the active server's outbox"
        );

        // Unreachable server clears reachability through the shared device agent.
        session.active.url = 'http://127.0.0.1:1';
        const failed = await invoke('agent.deviceEvents', { events: [] });
        expect(failed).toMatchObject({ transportError: expect.any(String) });
        expect(session.reachable).toBe(false);
    });
});

describe('the bridge backend platform tools', () => {
    it('runs file/directory pickers and CA import through the available OS tool', async () => {
        const { dataPath, caPath, bin } = tempRoot();
        const pemFile = path.join(dataPath, 'ca.pem');
        fs.writeFileSync(pemFile, '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----\n');
        const { session } = makeSession('http://127.0.0.1:1');
        const { native } = makeNative(() => undefined);
        setPath(bin);
        setPlatform('linux');

        const backend = createBridgeBackend({
            session,
            native: native as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath,
            platform: 'linux'
        });
        const invoke = (method: string, ...args: unknown[]) => backend.invoke(method, args);

        // No picker installed: the attempt falls through zenity/kdialog to null.
        expect(await invoke('agent.importCaCert')).toEqual({ ok: false });
        expect(await invoke('electron.openFileDialog')).toBeNull();
        expect(await invoke('electron.openDirectoryDialog')).toBeNull();

        // Only kdialog present: zenity ENOENT falls through to it.
        writeExecutable(bin, 'kdialog', `echo '${pemFile}'`);
        expect(await invoke('agent.importCaCert')).toEqual({ ok: true });
        expect(fs.readFileSync(caPath, 'utf8')).toContain('BEGIN CERTIFICATE');
        expect(await invoke('electron.openFileDialog')).toBe(pemFile);
        expect(await invoke('electron.openDirectoryDialog')).toBe(pemFile);

        // zenity cancellation (non-zero exit) and empty selection return null.
        writeExecutable(bin, 'zenity', 'exit 1');
        expect(await invoke('electron.openDirectoryDialog')).toBeNull();
        writeExecutable(bin, 'zenity', 'exit 0');
        expect(await invoke('electron.openFileDialog')).toBeNull();

        // zenity returns a readable non-certificate file, a directory, or a missing path.
        const bad = path.join(dataPath, 'bad.pem');
        fs.writeFileSync(bad, 'not a certificate');
        writeExecutable(bin, 'zenity', `echo '${bad}'`);
        expect(await invoke('agent.importCaCert')).toEqual({
            ok: false,
            error: 'That file does not look like a PEM certificate.'
        });
        writeExecutable(bin, 'zenity', `echo '${dataPath}'`);
        expect(await invoke('agent.importCaCert')).toMatchObject({ ok: false });
        writeExecutable(bin, 'zenity', `echo '${path.join(dataPath, 'missing.pem')}'`);
        expect(await invoke('agent.importCaCert')).toMatchObject({ ok: false });

        // Windows and macOS pickers run PowerShell / osascript.
        const winBin = path.join(path.dirname(bin), 'winbin');
        const macBin = path.join(path.dirname(bin), 'macbin');
        fs.mkdirSync(winBin, { recursive: true });
        fs.mkdirSync(macBin, { recursive: true });
        writeExecutable(winBin, 'powershell.exe', `echo '${pemFile}'`);
        writeExecutable(macBin, 'osascript', `echo '${pemFile}'`);
        setPlatform('win32');
        setPath(winBin);
        expect(await invoke('electron.openFileDialog')).toBe(pemFile);
        expect(await invoke('electron.openDirectoryDialog')).toBe(pemFile);
        setPlatform('darwin');
        setPath(macBin);
        expect(await invoke('electron.openFileDialog')).toBe(pemFile);
        expect(await invoke('electron.openDirectoryDialog')).toBe(pemFile);

        // An unsupported platform falls through to null.
        setPlatform('freebsd');
        expect(await invoke('electron.openFileDialog')).toBeNull();
    });

    it('sends desktop notifications through the platform tool and tolerates its absence', async () => {
        const { dataPath, caPath, bin } = tempRoot();
        const { session } = makeSession('http://127.0.0.1:1');
        const { native } = makeNative(() => undefined);
        const backend = createBridgeBackend({
            session,
            native: native as any,
            storage: { Get: () => '', Set() {}, Save() {} },
            dataPath,
            caPath,
            platform: 'linux'
        });
        const notify = async (...args: unknown[]) => backend.invoke('electron.desktopNotification', [...args, true]);

        const log = path.join(dataPath, 'notify.log');
        setPlatform('linux');
        setPath(bin);
        writeExecutable(bin, 'notify-send', `printf '%s\\n' "$@" >> '${log}'`);
        await notify('Title', 'Body', undefined, false);
        await notify('Persistent', '', undefined, true);
        await vi.waitFor(() => {
            if (!fs.existsSync(log)) {
                throw new Error('notification not sent yet');
            }
            expect(fs.readFileSync(log, 'utf8')).toContain('-u');
        });
        const lines = fs.readFileSync(log, 'utf8');
        expect(lines).toContain('Title');
        expect(lines).toContain('Body');
        expect(lines).toContain('-u\ncritical\n-t\n0');
        expect(lines).toContain('Persistent');

        // macOS notifications use osascript.
        const macBin = path.join(path.dirname(bin), 'macnotify');
        const macLog = path.join(dataPath, 'mac.log');
        fs.mkdirSync(macBin, { recursive: true });
        writeExecutable(macBin, 'osascript', `printf '%s\\n' "$@" >> '${macLog}'`);
        setPlatform('darwin');
        setPath(macBin);
        await notify("Mac's", "Body's", undefined, false);
        await vi.waitFor(() => {
            if (!fs.existsSync(macLog)) {
                throw new Error('macOS notification not sent yet');
            }
            expect(fs.readFileSync(macLog, 'utf8')).toContain('display notification');
        });

        // Windows notifications use PowerShell.
        const winBin = path.join(path.dirname(bin), 'winnotify');
        const winLog = path.join(dataPath, 'win.log');
        fs.mkdirSync(winBin, { recursive: true });
        writeExecutable(winBin, 'powershell.exe', `printf '%s\\n' "$@" >> '${winLog}'`);
        setPlatform('win32');
        setPath(winBin);
        await notify("Win's", "Body's", undefined, false);
        await vi.waitFor(() => {
            if (!fs.existsSync(winLog)) {
                throw new Error('Windows notification not sent yet');
            }
            expect(fs.readFileSync(winLog, 'utf8')).toContain("Win''s");
        });

        // No notification daemon at all still runs the rest of the agent.
        const emptyBin = path.join(path.dirname(bin), 'empty');
        fs.mkdirSync(emptyBin, { recursive: true });
        setPlatform('linux');
        setPath(emptyBin);
        await expect(notify('Nobody', 'listens', undefined, false)).resolves.toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 20));
    });
});
