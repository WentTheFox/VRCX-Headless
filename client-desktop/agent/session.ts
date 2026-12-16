/**
 * Picks the stored default server for the headless desktop agent and
 * refreshes its bearer session, using the same `VRCX_Servers` list and
 * `/api/session/refresh` flow as the Electron main process
 * (`overlay/src-electron/serverConnection.js`).
 */
import { AgentServerSession, type ConnectResult, type SessionStorage } from './server-session.ts';

export type StoredServer = {
    url: string;
    token: string;
    label?: string;
    isDefault?: boolean;
};

export type { ConnectResult, SessionStorage };

export type ActiveServer = { url: string; token: string };

/**
 * Refreshes the stored token of the default server, persisting the new token
 * in the server list. Unreachable servers are retried with the same back-off
 * as Electron's startup; a server that refuses the token ends at once.
 */
export async function connectDefaultServer(
    storage: SessionStorage,
    options: { retryDelays?: number[]; sleep?: (ms: number) => Promise<void> } = {}
): Promise<ConnectResult> {
    const session = new AgentServerSession({ storage, appVersion: '0.0.0' });
    try {
        return await session.connectDefaultServer(options);
    } finally {
        session.stop();
    }
}
