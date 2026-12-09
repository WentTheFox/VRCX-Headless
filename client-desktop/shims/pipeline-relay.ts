/**
 * Routes the pipeline WebSocket through the headless server instead of
 * straight to VRChat, mirroring client-web/bootstrap.ts's own
 * `AppDebug.websocketDomain` override — but the desktop renderer has no
 * session cookie for the server's origin and a raw `new WebSocket()` can't
 * attach the `Authorization` header the server's `/api/stream` upgrade
 * requires, so the actual connection is opened in the main process (which
 * already holds the server token for RPC, see src-electron/main.js's
 * `vrcx-stream-connect`/`vrcx-stream-close` handlers) and relayed here as a
 * WebSocket-shaped object. `src/services/websocket.js`'s `connectWebSocket()`
 * only ever touches `.onopen`/`.onclose`/`.onerror`/`.onmessage`/`.close()`,
 * so that's all this needs to implement.
 *
 * Found live (2026-08-17): without this, the desktop renderer opened its
 * *own* separate, direct pipeline connection to VRChat (unmodified
 * `websocket.js`'s default behaviour) alongside the server's own pipeline
 * connection (the real store graph running in Node) for the same account —
 * each mints its own `/auth` token, and one rotating the token out from
 * under the other produced a real, intermittent "authToken doesn't
 * correspond with an active session" pipeline error frame. Routing through
 * the server's single connection (the same fix already proven for the web
 * client) removes the second, competing connection entirely.
 *
 * Also ports `client-web/bootstrap.ts`'s `installGroupInstanceRelayTap()` —
 * found live the same day: without it, the Groups sidebar stayed empty on
 * desktop even though `server/src/group-instance-relay.ts`'s synthetic
 * `vrcx-headless-group-instances` frame was arriving fine (visible as an
 * expected, harmless "Unknown pipeline type" log from `handlePipeline`,
 * which has no case for it by design — see that file's own doc comment).
 * The web client catches that specific frame with a second, independent tap
 * and calls `handleGroupUserInstances` directly; this relay forwarded every
 * frame to `.onmessage` but never did that second tap.
 */
import { AppDebug } from '../../vrcx/src/services/appConfig.js';
import { tapInternalFrame } from '../../client-web/shims/stream-frames.ts';
import { createStreamReconnector } from '../../client-web/shims/stream-reconnect.ts';

const RELAY_DOMAIN = 'vrcx-desktop-stream:';

export function installPipelineRelay() {
    AppDebug.websocketDomain = RELAY_DOMAIN;

    const NativeWebSocket = window.WebSocket;
    let activeSocket = null;
    const reconnector = createStreamReconnector();
    window.addEventListener('online', () => reconnector.retryNow());

    class DesktopRelayWebSocket {
        onopen: any = null;
        onclose: any = null;
        onerror: any = null;
        onmessage: any = null;
        readyState: any = 0; // CONNECTING

        // Any other address gets a real socket: a constructor may return a
        // different object, and the relay stands in only for its own.
        // oxlint-disable-next-line typescript/consistent-return
        constructor(url, protocols) {
            if (typeof url !== 'string' || !url.startsWith(RELAY_DOMAIN)) {
                return new NativeWebSocket(url, protocols);
            }
            // The relay tracks its one live socket.
            // oxlint-disable-next-line typescript/no-this-alias
            activeSocket = this;
            window.vrcxDesktopAgent.streamConnect();
        }

        close() {
            if (activeSocket === this) {
                activeSocket = null;
                window.vrcxDesktopAgent.streamClose();
            }
            this.readyState = 3; // CLOSED
        }
    }

    window.vrcxDesktopAgent.onStreamEvent((evt) => {
        const socket = activeSocket;
        if (!socket) {
            return;
        }
        switch (evt.type) {
            case 'open':
                socket.readyState = 1; // OPEN
                reconnector.onOpen();
                socket.onopen?.();
                break;
            case 'message':
                // These frames are not VRChat pipeline events: `handlePipeline`
                // would log them ("Unknown pipeline type" / "missing content").
                if (tapInternalFrame(evt.data)) {
                    break;
                }
                socket.onmessage?.({ data: evt.data });
                break;
            case 'close':
                socket.readyState = 3; // CLOSED
                activeSocket = null;
                reconnector.onClose();
                socket.onclose?.(
                    new CloseEvent('close', {
                        code: evt.code ?? 1006,
                        reason: evt.reason ?? ''
                    })
                );
                break;
            case 'error':
                socket.onerror?.();
                break;
        }
    });

    window.WebSocket = DesktopRelayWebSocket as any;
}
