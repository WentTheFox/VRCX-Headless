/**
 * What the desktop client's Electron preload and main process give the
 * renderer in headless mode, for the headless client's desktop variant:
 * `window.vrcxDesktopAgent` (RPC and the sync channel, carried by the main
 * process with the bearer token from `/api/login`), and inert native objects
 * where Electron would install .NET's. Enough to boot; the device channel
 * gives it behaviour later.
 */
import { record } from './recorder.ts';

type SyncEvent = { type: 'open' | 'message' | 'close'; query?: string; data?: string; code?: number; reason?: string };

/**
 * A native object whose every method is recorded and answers `undefined`, or
 * the value in `answers`; `members` are plain properties.
 */
function inertNative(name: string, answers: Record<string, () => unknown> = {}, members: Record<string, unknown> = {}) {
    return new Proxy(members, {
        get(target, method) {
            if (typeof method !== 'string' || method === 'then') {
                return undefined;
            }
            if (Object.hasOwn(target, method)) {
                return target[method];
            }
            return async (...args: unknown[]) => {
                record({ kind: 'action', variant: `${name}.${method}`, text: JSON.stringify(args) });
                return answers[method]?.();
            };
        }
    });
}

const noLines = () => [];

/** What the desktop's registry and VRChat's config.json hold, for a settings backup. */
export const FAKE_VRCHAT_REGISTRY = { VRC_HUD_ANCHOR_h1234: { data: 1, type: 4 } };
export const FAKE_VRCHAT_CONFIG_JSON = '{"cache_size":30}';

/** The machine-local `VRCX.json` store: `Get`/`Set` kept in memory, each write recorded, the rest inert. */
function machineStorage() {
    const data = new Map<string, string>();
    return inertNative(
        'VRCXStorage',
        {},
        {
            async Get(key: string) {
                return data.get(key) ?? '';
            },
            async Set(key: string, value: string) {
                record({ kind: 'action', variant: 'VRCXStorage.Set', text: JSON.stringify([key, value]) });
                data.set(key, value);
            }
        }
    );
}

/**
 * @param fetchFromMain The process's own `fetch`, as Electron's main process has it: no page headers
 * @param NativeWebSocket The process's own `WebSocket`, not the page's, which adds the page's headers
 */
export function installFakeDesktopPreload(
    origin: string,
    token: string,
    fetchFromMain: typeof fetch,
    NativeWebSocket: typeof WebSocket
) {
    const listeners: ((event: SyncEvent) => void)[] = [];
    const emit = (event: SyncEvent) => listeners.forEach((listener) => listener(event));
    let socket: WebSocket | null = null;

    // What `src-electron/serverConnection.js` does, without the version gate or the backpressure.
    const agent = {
        mode: 'headless',
        async rpc(body: string, headers: Record<string, string>) {
            try {
                const response = await fetchFromMain(new URL('/api/rpc', origin), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...headers },
                    body
                });
                return { httpStatus: response.status, body: await response.text() };
            } catch (err) {
                return { transportError: 'unknown', error: String(err) };
            }
        },
        syncConnect(query: string) {
            agent.syncClose();
            const url = new URL(`/api/sync?${query}`, origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            const opened = new NativeWebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as any);
            socket = opened;
            const live = () => socket === opened;
            opened.addEventListener('open', () => live() && emit({ type: 'open', query }));
            opened.addEventListener(
                'message',
                (event) => live() && emit({ type: 'message', data: String(event.data) })
            );
            opened.addEventListener('close', (event) => {
                if (live()) {
                    socket = null;
                    emit({ type: 'close', query, code: event.code, reason: event.reason });
                }
            });
        },
        syncClose() {
            const current = socket;
            socket = null;
            current?.close();
        },
        syncAck() {},
        onSyncEvent(listener: (event: SyncEvent) => void) {
            listeners.push(listener);
        },
        getServerStatus: async () => ({ url: origin }),
        logoutServer: async () => ({ ok: true }),
        getLocalUpdateInfo: async () => null
    };

    Object.assign(globalThis.window, {
        vrcxDesktopAgent: agent,
        electron: inertNative(
            'electron',
            {},
            { ipcRenderer: { on() {}, once() {}, removeListener() {}, send() {}, invoke: async () => undefined } }
        ),
        // A PC with VRChat's settings: the registry folder, the registry and config.json can be read.
        AppApi: inertNative('AppApi', {
            GetVersion: () => globalThis.VERSION,
            HasVRChatRegistryFolder: () => true,
            GetVRChatRegistryJson: () => JSON.stringify(FAKE_VRCHAT_REGISTRY),
            ReadConfigFile: () => FAKE_VRCHAT_CONFIG_JSON
        }),
        AppApiVrElectron: inertNative('AppApiVrElectron'),
        // No game log: the device harness's fake LogWatcher answers these with lines.
        LogWatcher: inertNative('LogWatcher', { Get: noLines, GetLogLines: noLines, GetNotificationLog: noLines }),
        Discord: inertNative('Discord'),
        AssetBundleManager: inertNative('AssetBundleManager'),
        VRCXStorage: machineStorage()
    });
}
