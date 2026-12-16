/**
 * The preload-equivalent script the agent injects into the desktop renderer
 * page. It implements the same `window.interopApi`, `window.vrcxDesktopAgent`
 * and `window.electron` surfaces as Electron's `preload.js`, over the agent's
 * same-origin HTTP invoke endpoint and event WebSocket. No fork client shim
 * needs to know whether it runs in Electron or a browser served by the agent.
 */
export const BRIDGE_PRELOAD_SCRIPT = String.raw`(() => {
    if (window.__vrcxAgentBridgeInstalled) {
        return;
    }
    window.__vrcxAgentBridgeInstalled = true;
    window.LINUX = true;
    window.WINDOWS = false;
    if (!window.process) {
        window.process = {
            platform: /Windows/i.test(navigator.userAgent) ? 'win32' : /Mac/i.test(navigator.userAgent) ? 'darwin' : 'linux',
            arch: 'x64',
            versions: {},
            env: {},
            argv: []
        };
    }

    const listeners = new Map();
    function onEvent(name, callback) {
        if (typeof callback !== 'function') {
            return () => {};
        }
        let set = listeners.get(name);
        if (!set) {
            set = new Set();
            listeners.set(name, set);
        }
        set.add(callback);
        return () => set.delete(callback);
    }
    function emitEvent(name, ...args) {
        const set = listeners.get(name);
        if (!set) {
            return;
        }
        for (const callback of [...set]) {
            try {
                callback(...args);
            } catch (err) {
                console.error('vrcx agent listener failed:', name, err);
            }
        }
    }

    async function invoke(method, args = []) {
        const response = await fetch('/__agent/invoke', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ method, args: Array.isArray(args) ? args : [args] })
        });
        let reply;
        try {
            reply = await response.json();
        } catch {
            throw new Error('The VRCX agent answered with an unreadable reply');
        }
        if (!response.ok || !reply.ok) {
            throw new Error(reply && reply.error ? reply.error : 'The VRCX agent refused the request');
        }
        return reply.result;
    }

    let eventsSocket = null;
    let reconnectTimer = null;
    function connectEvents() {
        if (eventsSocket && eventsSocket.readyState <= 1) {
            return;
        }
        const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
        eventsSocket = new WebSocket(scheme + '//' + location.host + '/__agent/ws');
        eventsSocket.addEventListener('message', (message) => {
            let packet;
            try {
                packet = JSON.parse(String(message.data));
            } catch {
                return;
            }
            if (!packet || packet.type !== 'event') {
                return;
            }
            if (packet.name === 'sync') {
                emitEvent('sync', packet.data);
            } else if (packet.name === 'serverStatusChanged') {
                emitEvent('serverStatusChanged', packet.data);
            } else if (packet.name === 'serverRestartRequested') {
                location.reload();
            } else if (packet.name === 'launch-command') {
                emitEvent('launch-command', packet.data);
            } else if (packet.name === 'transferProgress') {
                emitEvent('transferProgress', packet.data);
            } else if (packet.name === 'systemThemeChanged') {
                emitEvent('systemThemeChanged', {}, packet.data);
            }
        });
        eventsSocket.addEventListener('close', () => {
            eventsSocket = null;
            if (!reconnectTimer) {
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    connectEvents();
                }, 1000);
            }
        });
        eventsSocket.addEventListener('error', () => {});
    }
    connectEvents();
    window.addEventListener('focus', () => emitEvent('browserFocus', {}));
    window.addEventListener('blur', () => emitEvent('browserBlur', {}));

    const media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    if (media && media.addEventListener) {
        media.addEventListener('change', (event) => emitEvent('systemThemeChanged', {}, event.matches));
    }
    window.addEventListener('beforeunload', () => {
        try {
            eventsSocket && eventsSocket.close();
        } catch {}
    });

    window.interopApi = {
        callDotNetMethod: (className, methodName, args) =>
            invoke('interop.callDotNetMethod', [className, methodName, Array.isArray(args) ? args : []])
    };

    function fire(method, args) {
        const promise = invoke(method, args);
        promise.catch((err) => console.error('VRCX agent call failed:', method, err));
        return promise;
    }

    const agent = {
        mode: 'headless',
        hostedDeviceChannel: true,
        // The agent's state host emits Discord/backup/overlay side effects; a page must not repeat them.
        headlessStateHost: true,
        transferToServer: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
        useExistingServer: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
        modeOidcStart: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
        modeOidcPoll: () => Promise.resolve({ ok: false, error: 'Local mode is not available in the lightweight agent.' }),
        getTransferState: () => Promise.resolve({ phase: 'idle' }),
        abortTransfer: () => Promise.resolve({ ok: true }),
        getLocalUpdateInfo: () => invoke('agent.getLocalUpdateInfo'),
        onTransferProgress: (callback) => onEvent('transferProgress', callback),
        connectToServer: async (url, code) => {
            const result = await invoke('agent.connectToServer', [url, code]);
            if (result && result.ok) {
                location.assign('/');
            }
            return result;
        },
        oidcConfig: (url) => invoke('agent.oidcConfig', [url]),
        oidcDeviceStart: (url) => invoke('agent.oidcDeviceStart', [url]),
        oidcDevicePoll: async (url, deviceCode) => {
            const result = await invoke('agent.oidcDevicePoll', [url, deviceCode]);
            if (result && result.ok && result.status === 'ok') {
                location.assign('/');
            }
            return result;
        },
        checkTotpSetupNeeded: (url) => invoke('agent.checkTotpSetupNeeded', [url]),
        confirmTotpSetup: async (url, secret, code) => {
            const result = await invoke('agent.confirmTotpSetup', [url, secret, code]);
            if (result && result.ok) {
                location.assign('/');
            }
            return result;
        },
        rpc: (body, headers, options) => invoke('agent.rpc', [body, headers, options]),
        getServerUpdateInfo: () => invoke('agent.getServerUpdateInfo'),
        outboxRead: () => invoke('agent.outboxRead'),
        outboxAppend: (key, record, durable) => invoke('agent.outboxAppend', [key, record, durable]),
        outboxTrim: (key, seqs) => invoke('agent.outboxTrim', [key, seqs]),
        deviceHello: (body) => invoke('agent.deviceHello', [body]),
        deviceEvents: (body) => invoke('agent.deviceEvents', [body]),
        releaseSeat: (body) => invoke('agent.releaseSeat', [body]),
        forgetDevice: (body) => invoke('agent.forgetDevice', [body]),
        logWatcherGet: () => invoke('agent.logWatcherGet'),
        logWatcherGetLogLines: () => invoke('agent.logWatcherGetLogLines'),
        logWatcherSetDateTill: (date) => invoke('agent.logWatcherSetDateTill', [date]),
        logWatcherReset: () => invoke('agent.logWatcherReset'),
        logWatcherGetNotificationLog: (since) => invoke('agent.logWatcherGetNotificationLog', [since]),
        getServerHealth: () => invoke('agent.getServerHealth'),
        listServers: () => invoke('agent.listServers'),
        switchServer: (url) => invoke('agent.switchServer', [url]),
        removeServer: (url) => invoke('agent.removeServer', [url]),
        logoutServer: async (url) => {
            const result = await invoke('agent.logoutServer', [url]);
            if (result && result.ok) {
                location.assign('/setup/');
            }
            return result;
        },
        signInServer: (url) => {
            const promise = invoke('agent.signInServer', [url]);
            promise.then((result) => {
                if (result && result.ok) {
                    location.assign('/setup/');
                }
            });
            return promise;
        },
        takeSignInUrl: () => invoke('agent.takeSignInUrl'),
        setDefaultServer: (url) => invoke('agent.setDefaultServer', [url]),
        getServerStatus: () => invoke('agent.getServerStatus'),
        onServerStatusChanged: (callback) => onEvent('serverStatusChanged', callback),
        importCaCert: () => invoke('agent.importCaCert'),
        removeCaCert: () => invoke('agent.removeCaCert'),
        getCaCertStatus: () => invoke('agent.getCaCertStatus'),
        syncConnect: (query) => {
            fire('agent.syncConnect', [query]);
        },
        syncClose: () => {
            fire('agent.syncClose');
        },
        syncAck: (bytes) => {
            fire('agent.syncAck', [bytes]);
        },
        onSyncEvent: (callback) => onEvent('sync', callback),
        checkForUpdate: () => invoke('agent.checkForUpdate'),
        restartAgent: () => invoke('agent.restartAgent')
    };
    window.vrcxDesktopAgent = agent;

    let themeSource = 'system';
    function emitTheme() {
        if (themeSource === 'dark') {
            emitEvent('systemThemeChanged', {}, true);
        } else if (themeSource === 'light') {
            emitEvent('systemThemeChanged', {}, false);
        } else if (media) {
            emitEvent('systemThemeChanged', {}, media.matches);
        }
    }

    window.electron = {
        getArch: () => invoke('electron.getArch'),
        getTempAutoAccept: () => invoke('electron.getTempAutoAccept'),
        setTempAutoAccept: (state) => invoke('electron.setTempAutoAccept', [state]),
        getClipboardText: () => invoke('electron.getClipboardText'),
        getNoUpdater: () => invoke('electron.getNoUpdater'),
        getCanSelfUpdate: () => invoke('electron.getCanSelfUpdate'),
        setTrayIconNotification: (color) => {
            fire('electron.setTrayIconNotification', [color]);
            return Promise.resolve();
        },
        flashWindow: () => {
            fire('electron.flashWindow');
            return Promise.resolve();
        },
        setThemeSource: (source) => {
            if (source === 'system' || source === 'light' || source === 'dark') {
                themeSource = source;
                emitTheme();
            }
            return invoke('electron.setThemeSource', [source]);
        },
        onSystemThemeChanged: (callback) => onEvent('systemThemeChanged', callback),
        openFileDialog: () => invoke('electron.openFileDialog'),
        openDirectoryDialog: () => invoke('electron.openDirectoryDialog'),
        onWindowPositionChanged: () => () => {},
        onWindowSizeChanged: () => () => {},
        onWindowStateChange: () => () => {},
        onBrowserFocus: (callback) => onEvent('browserFocus', callback),
        onBrowserBlur: (callback) => onEvent('browserBlur', callback),
        desktopNotification: (title, body, icon, persistent) => {
            try {
                if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
                    new Notification(String(title || ''), { body: String(body || ''), icon: icon || undefined });
                }
            } catch {}
            return invoke('electron.desktopNotification', [title, body, icon, persistent]);
        },
        restartApp: (isUpgrade = false) => invoke('electron.restartApp', [isUpgrade]),
        getOverlayWindow: () => Promise.resolve(false),
        updateVr: () => Promise.resolve(),
        ipcRenderer: {
            on: (channel, func) => {
                if (channel === 'launch-command') {
                    return onEvent('launch-command', (...args) => func(...args));
                }
                return undefined;
            }
        }
    };
})();
`;
