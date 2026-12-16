/**
 * The no-tab desktop state host (Phase 4 of the lightweight desktop plan):
 * runs upstream's real Pinia store graph in a small Node process connected to
 * the server through the agent's loopback bridge. It owns the outputs the
 * renderer usually drives: the VR overlay state feed (`ExecuteVrOverlayFunction`),
 * Discord presence, automatic VRChat settings backup/restore and native
 * desktop notifications. It has no page and no Chromium renderer; the user's
 * browser tab can come and go independently.
 *
 * The process is started by `client-desktop/agent/state-host-process.ts` with
 * `VRCX_AGENT_BRIDGE_ORIGIN` and `VRCX_AGENT_BRIDGE_TOKEN`, and every call it
 * makes goes through the same authenticated bridge the browser uses.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WebSocket: WsWebSocket } = require('ws');

const origin = process.env.VRCX_AGENT_BRIDGE_ORIGIN ?? '';
const token = process.env.VRCX_AGENT_BRIDGE_TOKEN ?? '';
if (!origin || !token) {
    console.error('[state-host] VRCX_AGENT_BRIDGE_ORIGIN and VRCX_AGENT_BRIDGE_TOKEN are required');
    process.exit(2);
}

const headers = { Cookie: `vrcx_agent=${encodeURIComponent(token)}`, Origin: origin };

async function invoke(method: string, args: unknown[] = []): Promise<any> {
    const response = await fetch(`${origin}/__agent/invoke`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, args })
    });
    let reply: any;
    try {
        reply = await response.json();
    } catch {
        throw new Error('The VRCX agent answered with an unreadable reply');
    }
    if (!response.ok || !reply?.ok) {
        throw new Error(reply?.error ?? 'The VRCX agent refused the request');
    }
    return reply.result;
}

const listeners = new Map<string, Set<(...args: any[]) => void>>();
function emit(name: string, ...args: unknown[]) {
    const set = listeners.get(name);
    if (!set) {
        return;
    }
    for (const callback of set) {
        try {
            callback(...args);
        } catch (err) {
            console.error('[state-host] listener failed', name, err);
        }
    }
}
function on(name: string, callback: (...args: any[]) => void): () => void {
    let set = listeners.get(name);
    if (!set) {
        set = new Set();
        listeners.set(name, set);
    }
    set.add(callback);
    const own = set;
    return () => own.delete(callback);
}

function fire(method: string, args: unknown[] = []) {
    const promise = invoke(method, args);
    promise.catch((err) => console.error('[state-host] agent call failed:', method, err));
    return promise;
}

let eventsSocket: any = null;
let eventsReadyResolve: (() => void) | null = null;
const eventsReady = new Promise<void>((resolve) => {
    eventsReadyResolve = resolve;
});
let reconnectTimer: NodeJS.Timeout | null = null;
let stopping = false;

function connectEvents() {
    if (stopping) {
        return;
    }
    const ws = new WsWebSocket(`${origin.replace(/^http/, 'ws')}/__agent/ws`, { headers });
    eventsSocket = ws;
    ws.on('open', () => eventsReadyResolve?.());
    ws.on('message', (data) => {
        let packet: any;
        try {
            packet = JSON.parse(String(data));
        } catch {
            return;
        }
        if (!packet || packet.type !== 'event') {
            return;
        }
        if (packet.name === 'sync') {
            emit('sync', packet.data);
        } else if (packet.name === 'serverStatusChanged') {
            emit('serverStatusChanged', packet.data);
        } else if (packet.name === 'systemThemeChanged') {
            emit('systemThemeChanged', {}, packet.data);
        } else if (packet.name === 'launch-command') {
            emit('launch-command', packet.data);
        }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
        if (eventsSocket === ws) {
            eventsSocket = null;
        }
        if (!stopping && !reconnectTimer) {
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                connectEvents();
            }, 1000);
        }
    });
}

function nativeObject(className: string) {
    return new Proxy(
        {},
        {
            get(_target, methodName) {
                if (typeof methodName !== 'string' || methodName === 'then') {
                    return undefined;
                }
                return (...args: unknown[]) => invoke('interop.callDotNetMethod', [className, methodName, args]);
            }
        }
    );
}

// Native globals the store graph reaches through window/global names. They
// call the agent's in-process .NET objects through the bridge, so overlay,
// Discord, registry backup, game launch and screenshots are the real ones.
const interopApi = {
    callDotNetMethod: (className: string, methodName: string, args: unknown[]) =>
        invoke('interop.callDotNetMethod', [className, methodName, Array.isArray(args) ? args : []])
};

const backendConfig = {
    connectToServer: (url: string, code: string) => invoke('agent.connectToServer', [url, code]),
    oidcConfig: (url: string) => invoke('agent.oidcConfig', [url]),
    oidcDeviceStart: (url: string) => invoke('agent.oidcDeviceStart', [url]),
    oidcDevicePoll: (url: string, deviceCode: string) => invoke('agent.oidcDevicePoll', [url, deviceCode]),
    checkTotpSetupNeeded: (url: string) => invoke('agent.checkTotpSetupNeeded', [url]),
    confirmTotpSetup: (url: string, secret: string, code: string) =>
        invoke('agent.confirmTotpSetup', [url, secret, code]),
    rpc: (body: string, rpcHeaders: Record<string, string>, options: unknown) =>
        invoke('agent.rpc', [body, rpcHeaders, options]),
    getServerUpdateInfo: () => invoke('agent.getServerUpdateInfo'),
    outboxRead: () => invoke('agent.outboxRead'),
    outboxAppend: (key: string, record: unknown, durable?: boolean) =>
        invoke('agent.outboxAppend', [key, record, durable]),
    outboxTrim: (key: string, seqs: number[]) => invoke('agent.outboxTrim', [key, seqs]),
    deviceHello: (body: unknown) => invoke('agent.deviceHello', [body]),
    deviceEvents: (body: unknown) => invoke('agent.deviceEvents', [body]),
    releaseSeat: (body: unknown) => invoke('agent.releaseSeat', [body]),
    forgetDevice: (body: unknown) => invoke('agent.forgetDevice', [body]),
    logWatcherGet: () => invoke('agent.logWatcherGet'),
    logWatcherGetLogLines: () => invoke('agent.logWatcherGetLogLines'),
    logWatcherSetDateTill: (date: string) => invoke('agent.logWatcherSetDateTill', [date]),
    logWatcherReset: () => invoke('agent.logWatcherReset'),
    logWatcherGetNotificationLog: (since: string) => invoke('agent.logWatcherGetNotificationLog', [since]),
    getServerHealth: () => invoke('agent.getServerHealth'),
    listServers: () => invoke('agent.listServers'),
    switchServer: (url: string) => invoke('agent.switchServer', [url]),
    removeServer: (url: string) => invoke('agent.removeServer', [url]),
    logoutServer: (url: string) => invoke('agent.logoutServer', [url]),
    signInServer: (url: string) => invoke('agent.signInServer', [url]),
    takeSignInUrl: () => invoke('agent.takeSignInUrl'),
    setDefaultServer: (url: string) => invoke('agent.setDefaultServer', [url]),
    getServerStatus: () => invoke('agent.getServerStatus'),
    importCaCert: () => invoke('agent.importCaCert'),
    removeCaCert: () => invoke('agent.removeCaCert'),
    getCaCertStatus: () => invoke('agent.getCaCertStatus'),
    checkForUpdate: () => invoke('agent.checkForUpdate'),
    restartAgent: () => invoke('agent.restartAgent')
};

const desktopAgent = {
    mode: 'headless',
    hostedDeviceChannel: true,
    // This process is the state host; the browser preload sets the opposite
    // flag so the two do not both emit Discord/backup/overlay side effects.
    headlessStateHost: false,
    transferToServer: () =>
        Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
    useExistingServer: () =>
        Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
    modeOidcStart: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
    modeOidcPoll: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
    getTransferState: () => Promise.resolve({ phase: 'idle' }),
    abortTransfer: () => Promise.resolve({ ok: true }),
    getLocalUpdateInfo: () =>
        Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
    onTransferProgress: () => () => {},
    getServerUpdateInfo: backendConfig.getServerUpdateInfo,
    rpc: backendConfig.rpc,
    outboxRead: backendConfig.outboxRead,
    outboxAppend: backendConfig.outboxAppend,
    outboxTrim: backendConfig.outboxTrim,
    deviceHello: backendConfig.deviceHello,
    deviceEvents: backendConfig.deviceEvents,
    releaseSeat: backendConfig.releaseSeat,
    forgetDevice: backendConfig.forgetDevice,
    logWatcherGet: backendConfig.logWatcherGet,
    logWatcherGetLogLines: backendConfig.logWatcherGetLogLines,
    logWatcherSetDateTill: backendConfig.logWatcherSetDateTill,
    logWatcherReset: backendConfig.logWatcherReset,
    logWatcherGetNotificationLog: backendConfig.logWatcherGetNotificationLog,
    getServerHealth: backendConfig.getServerHealth,
    listServers: backendConfig.listServers,
    switchServer: backendConfig.switchServer,
    removeServer: backendConfig.removeServer,
    logoutServer: backendConfig.logoutServer,
    signInServer: backendConfig.signInServer,
    takeSignInUrl: backendConfig.takeSignInUrl,
    setDefaultServer: backendConfig.setDefaultServer,
    getServerStatus: backendConfig.getServerStatus,
    onServerStatusChanged: (callback: (status: unknown) => void) => on('serverStatusChanged', callback),
    importCaCert: backendConfig.importCaCert,
    removeCaCert: backendConfig.removeCaCert,
    getCaCertStatus: backendConfig.getCaCertStatus,
    connectToServer: backendConfig.connectToServer,
    oidcConfig: backendConfig.oidcConfig,
    oidcDeviceStart: backendConfig.oidcDeviceStart,
    oidcDevicePoll: backendConfig.oidcDevicePoll,
    checkTotpSetupNeeded: backendConfig.checkTotpSetupNeeded,
    confirmTotpSetup: backendConfig.confirmTotpSetup,
    syncConnect: (query: string) => {
        void fire('agent.syncConnect', [query]);
    },
    syncClose: () => {
        void fire('agent.syncClose');
    },
    syncAck: (bytes: number) => {
        void fire('agent.syncAck', [bytes]);
    },
    onSyncEvent: (callback: (event: unknown) => void) => on('sync', callback),
    checkForUpdate: backendConfig.checkForUpdate,
    restartAgent: backendConfig.restartAgent
};

const electron = {
    getArch: () => invoke('electron.getArch'),
    getTempAutoAccept: () => invoke('electron.getTempAutoAccept'),
    setTempAutoAccept: (state: unknown) => invoke('electron.setTempAutoAccept', [state]),
    getClipboardText: () => invoke('electron.getClipboardText'),
    getNoUpdater: () => invoke('electron.getNoUpdater'),
    getCanSelfUpdate: () => invoke('electron.getCanSelfUpdate'),
    setTrayIconNotification: (color: unknown) => invoke('electron.setTrayIconNotification', [color]),
    flashWindow: () => invoke('electron.flashWindow'),
    setThemeSource: (source: string) => invoke('electron.setThemeSource', [source]),
    onSystemThemeChanged: (callback: (...args: any[]) => void) => on('systemThemeChanged', callback),
    openFileDialog: () => invoke('electron.openFileDialog'),
    openDirectoryDialog: () => invoke('electron.openDirectoryDialog'),
    onWindowPositionChanged: () => () => {},
    onWindowSizeChanged: () => () => {},
    onWindowStateChange: () => () => {},
    onBrowserFocus: () => () => {},
    onBrowserBlur: () => () => {},
    desktopNotification: (title: string, body: string, icon?: string, persistent?: boolean) =>
        invoke('electron.desktopNotification', [title, body, icon, persistent]),
    restartApp: (isUpgrade = false) => invoke('electron.restartApp', [isUpgrade]),
    getOverlayWindow: () => Promise.resolve(false),
    updateVr: () => Promise.resolve(),
    ipcRenderer: {
        on: (channel: string, callback: (...args: any[]) => void) => {
            if (channel === 'launch-command') {
                return on('launch-command', callback);
            }
            return undefined;
        }
    }
};

function installGlobals() {
    const win = globalThis.window as any;
    win.interopApi = interopApi;
    win.vrcxDesktopAgent = desktopAgent;
    win.electron = electron;
    win.AppApi = nativeObject('AppApiElectron');
    win.AppApiVrElectron = nativeObject('AppApiVrElectron');
    win.LogWatcher = nativeObject('LogWatcher');
    win.Discord = nativeObject('Discord');
    win.AssetBundleManager = nativeObject('AssetBundleManager');
    win.VRCXStorage = nativeObject('VRCXStorage');
    win.WebApi = nativeObject('WebApi');
    win.SQLite = nativeObject('SQLite');
}

async function main() {
    connectEvents();
    await eventsReady;
    installGlobals();

    const { installDesktopGlobals } = await import('../shims/install-globals.ts');
    installDesktopGlobals();

    const { mountHeadlessApp } = await import('../../server/src/app.ts');
    const { stores } = await mountHeadlessApp();
    const { getGameLogTable } = await import('../../vrcx/src/coordinators/gameLogCoordinator.js');
    const { runUpdateIsGameRunningFlow, runUpdateIsHmdAfkFlow } =
        await import('../../vrcx/src/coordinators/gameCoordinator.js');
    const { addGameLogEvent } = await import('../../vrcx/src/coordinators/gameLogCoordinator.js');
    (globalThis as any).$pinia = stores;
    (globalThis as any).$bridge = {
        updateIsGameRunning: runUpdateIsGameRunningFlow,
        updateIsHmdAfk: runUpdateIsHmdAfkFlow,
        addGameLogEvent
    };

    stores.updateLoop.updateLoop();
    if (await stores.vrcx.waitForDatabaseInit()) {
        getGameLogTable();
        await stores.auth.migrateStoredUsers();
        stores.auth.autoLoginAfterMounted();
        stores.vrcx.checkAutoBackupRestoreVrcRegistry();
    }

    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    process.stdin.resume();
    process.stdin.on('end', () => void shutdown());
}

async function shutdown() {
    if (stopping) {
        return;
    }
    stopping = true;
    try {
        eventsSocket?.close();
    } catch {
        // Already closed.
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    try {
        await invoke('agent.syncClose');
    } catch {
        // The agent may already be gone.
    }
    process.exit(0);
}

await main();
