/**
 * The loopback bridge's dispatcher: maps the preload-equivalent script's
 * invoke methods onto the agent's native interop, server session, device
 * transport and local files. Nothing here hands a server bearer token to the
 * page; RPC, sync and device requests are made by the agent.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import type { NativeRuntime } from './native.ts';
import type { AgentServerSession } from './server-session.ts';
import type { BridgeBackend } from './bridge.ts';

const require = createRequire(import.meta.url);
const { createDesktopDeviceAgent, devicePlatform } = require('../../overlay/src-electron/desktopDeviceAgent.js');
const { createTempAutoAcceptStore } = require('../../overlay/src-electron/tempAutoAcceptStore.js');
const execFileAsync = promisify(execFile);

export type BridgeBackendOptions = {
    session: AgentServerSession;
    native: NativeRuntime;
    storage: { Get(key: string): string; Set(key: string, value: string): void; Save(): void };
    dataPath: string;
    caPath: string;
    getReader?: () => any;
    onSessionConnected?: (url: string) => void;
    onRestart?: () => void;
    log?: (message: string, detail?: unknown) => void;
    arch?: string;
    platform?: NodeJS.Platform | (() => NodeJS.Platform);
};

function jsonSafe(value: unknown, depth = 0): unknown {
    if (depth > 12) {
        return undefined;
    }
    if (value === null || value === undefined) {
        return value;
    }
    const type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') {
        return value;
    }
    if (type === 'bigint') {
        return (value as bigint).toString();
    }
    if (type === 'function' || type === 'symbol') {
        return undefined;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return Buffer.from(value as ArrayBufferView as any).toString('base64');
    }
    if (Array.isArray(value)) {
        return value.map((entry) => jsonSafe(entry, depth + 1));
    }
    if (value instanceof Map) {
        return Object.fromEntries([...value].map(([key, entry]) => [String(key), jsonSafe(entry, depth + 1)]));
    }
    if (value instanceof Set) {
        return [...value].map((entry) => jsonSafe(entry, depth + 1));
    }
    try {
        const asJson = JSON.parse(JSON.stringify(value));
        if (asJson !== null && typeof asJson === 'object') {
            return asJson;
        }
    } catch {
        // Fall through to an own-property copy.
    }
    try {
        const copy: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>)) {
            copy[key] = jsonSafe((value as Record<string, unknown>)[key], depth + 1);
        }
        return copy;
    } catch {
        return JSON.stringify(value) ?? '';
    }
}

async function choosePath(kind: 'file' | 'directory', title: string): Promise<string | null> {
    const platform = process.platform;
    try {
        if (platform === 'linux') {
            const attempts: [string, string[]][] = [
                [
                    'zenity',
                    [
                        '--file-selection',
                        `--title=${title}`,
                        ...(kind === 'file'
                            ? ['--file-filter=Certificates | *.pem *.crt *.cer', '--file-filter=All files | *']
                            : ['--directory'])
                    ]
                ],
                ['kdialog', [kind === 'directory' ? '--getexistingdirectory' : '--getopenfilename', title]]
            ];
            for (const [command, args] of attempts) {
                try {
                    // Try the picker tools in order until one exists.
                    // oxlint-disable-next-line eslint/no-await-in-loop
                    const { stdout } = await execFileAsync(command, args, { encoding: 'utf8', timeout: 120_000 });
                    const chosen = String(stdout).trim();
                    if (chosen) {
                        return chosen;
                    }
                    return null;
                } catch (err: any) {
                    if (err?.code === 'ENOENT') {
                        continue;
                    }
                    // A cancel returns non-zero with no output on both tools.
                    return null;
                }
            }
            return null;
        }
        if (platform === 'win32') {
            const filter = kind === 'file' ? 'Pem (*.pem)|*.pem|All files (*.*)|*.*' : '';
            const script =
                kind === 'file'
                    ? `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; $d.Title = '${title.replaceAll("'", "''")}'; $d.Filter = '${filter}'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.FileName) }`
                    : `Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '${title.replaceAll("'", "''")}'; if ($d.ShowDialog() -eq 'OK') { [Console]::Out.Write($d.SelectedPath) }`;
            const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], {
                encoding: 'utf8',
                timeout: 120_000
            });
            const chosen = String(stdout).trim();
            return chosen || null;
        }
        if (platform === 'darwin') {
            const script =
                kind === 'file'
                    ? `POSIX path of (choose file with prompt "${title}")`
                    : `POSIX path of (choose folder with prompt "${title}")`;
            const { stdout } = await execFileAsync('osascript', ['-e', script], { encoding: 'utf8', timeout: 120_000 });
            const chosen = String(stdout).trim();
            return chosen || null;
        }
    } catch {
        return null;
    }
    return null;
}

function showDesktopNotification(title: string, body: string, persistent: boolean) {
    const platform = process.platform;
    try {
        if (platform === 'linux') {
            const args = ['-a', 'VRCX', title];
            if (persistent) {
                args.push('-u', 'critical', '-t', '0');
            }
            args.push(body || '');
            const child = spawn('notify-send', args, { detached: true, stdio: 'ignore' });
            child.on('error', () => {});
            child.unref();
        } else if (platform === 'darwin') {
            const script = `display notification ${JSON.stringify(body || '')} with title ${JSON.stringify(title)}`;
            const child = spawn('osascript', ['-e', script], { detached: true, stdio: 'ignore' });
            child.on('error', () => {});
            child.unref();
        } else if (platform === 'win32') {
            const script = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.BalloonTipTitle = '${title.replaceAll("'", "''")}'; $n.BalloonTipText = '${(body || '').replaceAll("'", "''")}'; $n.Visible = $true; $n.ShowBalloonTip(5000); Start-Sleep -Seconds 6; $n.Dispose()`;
            const child = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', script], {
                detached: true,
                stdio: 'ignore',
                windowsHide: true
            });
            child.on('error', () => {});
            child.unref();
        }
    } catch {
        // A machine with no notification daemon still runs the rest of the agent.
    }
}

export function createBridgeBackend(
    options: BridgeBackendOptions
): BridgeBackend & { emit(name: string, data: unknown): void } {
    const { session, native, dataPath, caPath } = options;
    const log = options.log ?? (() => {});
    const listeners = new Set<(name: string, data: unknown) => void>();
    const tempStore = createTempAutoAcceptStore({
        filePath: path.join(dataPath, 'temp-auto-accept.json'),
        fs,
        os: require('node:os')
    });
    const deviceAgent = createDesktopDeviceAgent({
        getServer: () => session.active,
        setReachable: (next: boolean) => {
            if (next === session.reachable) {
                return;
            }
            session.reachable = next;
            emit('serverStatusChanged', session.getServerStatus());
        },
        platform: () =>
            typeof options.platform === 'function' ? options.platform() : (options.platform ?? process.platform),
        dataPath: () => dataPath,
        fs: require('node:fs/promises')
    });
    session.onEvent((event) => {
        if (event.name === 'sessionConnected') {
            options.onSessionConnected?.(event.data.url);
            return;
        }
        emit(event.name, event.data);
    });

    function emit(name: string, data: unknown) {
        for (const listener of listeners) {
            try {
                listener(name, data);
            } catch (err) {
                log('Bridge event listener failed', err);
            }
        }
    }

    function nativeCall(className: string, methodName: string, args: unknown[]): Promise<unknown> {
        const interop = native.interopApi;
        if (!interop || typeof interop.callMethod !== 'function') {
            throw new Error('The native backend is not available');
        }
        return Promise.resolve(interop.callMethod(className, methodName, args)).then((result) => jsonSafe(result));
    }

    const agentMethods: Record<string, (...args: any[]) => any> = {
        connectToServer: (url: string, code: string) => session.connectToServer(url, code),
        oidcConfig: (url: string) => session.oidcConfig(url),
        oidcDeviceStart: (url: string) => session.oidcDeviceStart(url),
        oidcDevicePoll: (url: string, deviceCode: string) => session.connectOidcDevice(url, deviceCode),
        checkTotpSetupNeeded: async (url: string) => {
            try {
                return { ok: true, ...(await session.checkTotpSetupNeeded(url)) };
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
        },
        confirmTotpSetup: (url: string, secret: string, code: string) => session.confirmTotpSetup(url, secret, code),
        rpc: (body: string, headers: Record<string, string>, rpcOptions: { timeoutMs?: number | null }) =>
            session.rpc(body, headers, rpcOptions),
        getServerUpdateInfo: () => session.getServerUpdateInfo(),
        getServerHealth: () => session.getServerHealth(),
        listServers: () => session.listServers(),
        switchServer: (url: string) => session.switchServer(url),
        removeServer: (url: string) => session.removeServer(url),
        logoutServer: (url: string) => session.logoutServer(url),
        signInServer: (url: string) => session.startSignIn(url),
        takeSignInUrl: () => session.takeSignInUrl(),
        setDefaultServer: (url: string) => session.setDefaultServer(url),
        getServerStatus: () => session.getServerStatus(),
        getLocalUpdateInfo: () => ({
            ok: false,
            error: 'Local mode is not available in the lightweight desktop agent.'
        }),
        checkForUpdate: () => session.checkForUpdate(),
        restartAgent: () => {
            options.onRestart?.();
            return { ok: true };
        },
        launchCommand: (command: string) => {
            emit('launch-command', command);
            return { ok: true };
        },
        importCaCert: async () => {
            const chosen = await choosePath('file', 'Import a CA certificate');
            if (!chosen) {
                return { ok: false };
            }
            let content: string;
            try {
                content = fs.readFileSync(chosen, 'utf8');
            } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : String(err) };
            }
            if (!content.includes('BEGIN CERTIFICATE')) {
                return { ok: false, error: 'That file does not look like a PEM certificate.' };
            }
            fs.mkdirSync(path.dirname(caPath), { recursive: true });
            fs.writeFileSync(caPath, content, 'utf8');
            return { ok: true };
        },
        removeCaCert: () => {
            fs.rmSync(caPath, { force: true });
            return { ok: true };
        },
        getCaCertStatus: () => ({ imported: fs.existsSync(caPath) }),
        outboxRead: () => deviceAgent.outboxRead(),
        outboxAppend: (key: string, record: unknown, durable: boolean) =>
            deviceAgent.outboxAppend(key, record, durable),
        outboxTrim: (key: string, seqs: number[]) => deviceAgent.outboxTrim(key, seqs),
        deviceHello: (body: unknown) => deviceAgent.deviceHello(body),
        deviceEvents: (body: unknown) => deviceAgent.deviceEvents(body),
        releaseSeat: (body: unknown) => deviceAgent.releaseSeat(body),
        forgetDevice: (body: unknown) => deviceAgent.forgetDevice(body),
        syncConnect: (query: string) => {
            session.syncConnect(query);
            return undefined;
        },
        syncClose: () => {
            session.syncClose();
            return undefined;
        },
        syncAck: (bytes: number) => {
            session.syncAck(bytes);
            return undefined;
        },
        logWatcherGet: async () => (options.getReader?.()?.Get ? await options.getReader().Get() : []),
        logWatcherGetLogLines: async () =>
            options.getReader?.()?.GetLogLines ? await options.getReader().GetLogLines() : [],
        logWatcherSetDateTill: async (date: string) => options.getReader?.()?.SetDateTill?.(date),
        logWatcherReset: async () => options.getReader?.()?.Reset?.(),
        logWatcherGetNotificationLog: async (since: string) =>
            options.getReader?.()?.GetNotificationLog ? await options.getReader().GetNotificationLog(since) : []
    };

    const electronMethods: Record<string, (...args: any[]) => any> = {
        getArch: () => options.arch ?? process.arch,
        getTempAutoAccept: () => tempStore.load(),
        setTempAutoAccept: (state: unknown) => tempStore.save(state),
        getClipboardText: async () => {
            try {
                return (await nativeCall('AppApi', 'GetClipboard', [])) ?? '';
            } catch {
                return '';
            }
        },
        // The lightweight agent has no Electron/upstream updater; fork updates are a packaging concern.
        getNoUpdater: () => true,
        getCanSelfUpdate: () => false,
        setTrayIconNotification: () => undefined,
        flashWindow: () => undefined,
        setThemeSource: () => undefined,
        openFileDialog: () => choosePath('file', 'Select a file'),
        openDirectoryDialog: () => choosePath('directory', 'Select a folder'),
        desktopNotification: (title: unknown, body: unknown, _icon: unknown, persistent: unknown) => {
            showDesktopNotification(String(title ?? ''), String(body ?? ''), persistent === true);
            return undefined;
        },
        restartApp: () => {
            options.onRestart?.();
            return undefined;
        }
    };

    return {
        onEvent(listener: (name: string, data: unknown) => void) {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        emit,
        async invoke(method: string, args: unknown[]) {
            if (method === 'interop.callDotNetMethod') {
                return nativeCall(String(args[0]), String(args[1]), Array.isArray(args[2]) ? args[2] : []);
            }
            if (method.startsWith('agent.')) {
                const name = method.slice('agent.'.length);
                const handler = agentMethods[name];
                if (!handler) {
                    throw new Error(`Unknown agent method: ${name}`);
                }
                return handler(...args);
            }
            if (method.startsWith('electron.')) {
                const name = method.slice('electron.'.length);
                const handler = electronMethods[name];
                if (!handler) {
                    throw new Error(`Unknown electron method: ${name}`);
                }
                return handler(...args);
            }
            throw new Error(`Unknown bridge method: ${method}`);
        }
    };
}

export { devicePlatform };
