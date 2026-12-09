/**
 * What the desktop client's Electron preload and main process give the
 * renderer in headless mode, for the headless client's desktop variant:
 * `window.vrcxDesktopAgent` (RPC and the client stream, carried by the main
 * process with the bearer token from `/api/login`), and inert native objects
 * where Electron would install .NET's. Enough to boot; the device channel
 * gives it behaviour later.
 */
import { record } from './recorder.ts';

type StreamEvent = { type: 'open' | 'message' | 'close' | 'error'; data?: string; code?: number; reason?: string };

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

/**
 * @param fetchFromMain The process's own `fetch`, as Electron's main process has it: no page headers
 */
export function installFakeDesktopPreload(origin: string, token: string, fetchFromMain: typeof fetch) {
    const listeners: ((event: StreamEvent) => void)[] = [];
    const emit = (event: StreamEvent) => listeners.forEach((listener) => listener(event));
    let socket: WebSocket | null = null;
    const NativeWebSocket = globalThis.WebSocket;

    const agent = {
        mode: 'headless',
        async rpc(target: string, method: string, args: unknown[]) {
            const response = await fetchFromMain(new URL('/api/rpc', origin), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                body: JSON.stringify({ target, method, args })
            });
            return response.json();
        },
        streamConnect() {
            const url = new URL('/api/stream', origin);
            url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
            const opened = new NativeWebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as any);
            socket = opened;
            opened.addEventListener('open', () => emit({ type: 'open' }));
            opened.addEventListener('message', (event) => emit({ type: 'message', data: String(event.data) }));
            opened.addEventListener('error', () => emit({ type: 'error' }));
            opened.addEventListener('close', (event) => {
                if (socket === opened) {
                    socket = null;
                }
                emit({ type: 'close', code: event.code, reason: event.reason });
            });
        },
        streamClose() {
            socket?.close();
            socket = null;
        },
        onStreamEvent(listener: (event: StreamEvent) => void) {
            listeners.push(listener);
        },
        getLocalUpdateInfo: async () => null
    };

    Object.assign(globalThis.window, {
        vrcxDesktopAgent: agent,
        electron: inertNative(
            'electron',
            {},
            { ipcRenderer: { on() {}, once() {}, removeListener() {}, send() {}, invoke: async () => undefined } }
        ),
        AppApi: inertNative('AppApi', { GetVersion: () => globalThis.VERSION }),
        AppApiVrElectron: inertNative('AppApiVrElectron'),
        // No game log: the device harness's fake LogWatcher answers these with lines.
        LogWatcher: inertNative('LogWatcher', { Get: noLines, GetLogLines: noLines, GetNotificationLog: noLines }),
        Discord: inertNative('Discord'),
        AssetBundleManager: inertNative('AssetBundleManager'),
        VRCXStorage: inertNative('VRCXStorage')
    });
}
