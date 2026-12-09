/**
 * `client-desktop/shims/pipeline-relay.ts`: the desktop's stand-in for the
 * pipeline WebSocket, fed by the main process's connection to the server.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const appConfig = vi.hoisted(() => ({ AppDebug: { websocketDomain: '' } }));
vi.mock('../../vrcx/src/services/appConfig.js', () => appConfig);
const reconnector = vi.hoisted(() => ({ onOpen: vi.fn(), onClose: vi.fn(), retryNow: vi.fn() }));
vi.mock('../../client-web/shims/stream-reconnect.ts', () => ({ createStreamReconnector: () => reconnector }));

const { installPipelineRelay } = await import('../../client-desktop/shims/pipeline-relay.ts');

class NativeSocket {
    url: string;
    constructor(url: string) {
        this.url = url;
    }
}

function install() {
    let emit: (evt: Record<string, unknown>) => void = () => {};
    const agent = {
        streamConnect: vi.fn(),
        streamClose: vi.fn(),
        onStreamEvent: (listener) => {
            emit = listener;
        }
    };
    const win: Record<string, any> = { WebSocket: NativeSocket, addEventListener: vi.fn(), vrcxDesktopAgent: agent };
    vi.stubGlobal('window', win);
    installPipelineRelay();
    return { win, agent, emit: (evt) => emit(evt) };
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe('desktop pipeline relay', () => {
    it('stands in only for the relay address and starts closed handlers', () => {
        const { win, agent } = install();
        expect(appConfig.AppDebug.websocketDomain).toBe('vrcx-desktop-stream:');

        const other = new win.WebSocket('wss://example.invalid');
        expect(other).toBeInstanceOf(NativeSocket);
        expect(agent.streamConnect).not.toHaveBeenCalled();

        const relay = new win.WebSocket('vrcx-desktop-stream:pipeline');
        expect(relay).not.toBeInstanceOf(NativeSocket);
        expect(relay.readyState).toBe(0);
        expect([relay.onopen, relay.onclose, relay.onerror, relay.onmessage]).toEqual([null, null, null, null]);
        expect(agent.streamConnect).toHaveBeenCalledTimes(1);
    });

    it('opens, forwards messages and closes as the main process reports', () => {
        const { win, agent, emit } = install();
        const relay = new win.WebSocket('vrcx-desktop-stream:pipeline');
        // The relay has only the handler properties upstream's websocket.js sets.
        Object.assign(relay, { onopen: vi.fn(), onmessage: vi.fn() });

        emit({ type: 'open' });
        expect(relay.readyState).toBe(1);
        expect(relay.onopen).toHaveBeenCalled();
        expect(reconnector.onOpen).toHaveBeenCalled();

        emit({ type: 'message', data: '{"type":"friend-online"}' });
        expect(relay.onmessage).toHaveBeenCalledWith({ data: '{"type":"friend-online"}' });

        relay.close();
        expect(relay.readyState).toBe(3);
        expect(agent.streamClose).toHaveBeenCalledTimes(1);
    });
});
