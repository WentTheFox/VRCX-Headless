/**
 * An app older than its server finds its update while the link refuses
 * RPCs: the link closed with 4002 runs the desktop's mismatch action, and
 * the update check it starts (`window.updateService`, as the fork updater
 * and Settings' Retry call it) reads the server's update info through the
 * main process, sending no RPC.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { createElectronTransport, type SyncEvent } from '../../../shared/link/transport-electron.ts';
import { CLOSE_CODES } from '../../../shared/protocol/version.ts';
import { fakeActions, quietLog } from './fakes.ts';

const mocks = vi.hoisted(() => ({
    toast: { error: vi.fn() },
    updateChecks: [] as Promise<unknown>[],
    /** What the check leaves its status as; the real one installs, or returns early */
    statusAfterCheck: 'installing',
    store: null as null | Record<string, any>
}));
vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
// The store's check calls `updateService.getUpdateInfo({ force })` (`src/stores/vrcxUpdaterFork.js`); so does this.
vi.mock('../../../vrcx-patched/src/stores/vrcxUpdater.js', () => ({
    useVRCXUpdaterStore: () => {
        mocks.store ??= {
            appVersion: '',
            canSelfUpdate: true,
            forkUpdateStatus: 'idle',
            checkForForkUpdate(options: { force?: boolean }) {
                const check = (window as any).updateService.getUpdateInfo({ force: options.force });
                mocks.updateChecks.push(check);
                return check.then(
                    () => {
                        mocks.store.forkUpdateStatus = mocks.statusAfterCheck;
                        return undefined;
                    },
                    () => {
                        mocks.store.forkUpdateStatus = mocks.statusAfterCheck;
                    }
                );
            }
        };
        return mocks.store;
    }
}));

const { setRpcLink } = await import('../../../client-desktop/shims/agent-rpc.ts');
const { onDesktopProtocolMismatch } = await import('../../../client-desktop/shims/link-actions.ts');
const { updateService } = await import('../../../client-desktop/shims/update-service.ts');

const INFO = { serverVersion: '20261114.11.0', release: { tag: 'v20261114.11.0' }, repo: 'a/b', repoLocked: false };

function fakeAgent() {
    let listener: ((event: SyncEvent) => void) | null = null;
    const agent = {
        connects: [] as string[],
        syncConnect: vi.fn((query: string) => agent.connects.push(query)),
        syncClose: vi.fn(),
        syncAck: vi.fn(),
        onSyncEvent: (callback: (event: SyncEvent) => void) => {
            listener = callback;
        },
        rpc: vi.fn(async () => ({ httpStatus: 200, body: JSON.stringify({ ok: true, result: INFO }) })),
        getServerUpdateInfo: vi.fn(async () => ({ ok: true, result: INFO })),
        emit: (event: SyncEvent) => listener?.(event)
    };
    return agent;
}

async function linkOn(agent: ReturnType<typeof fakeAgent>) {
    (window as any).vrcxDesktopAgent = agent;
    (window as any).updateService = updateService;
    const link = createLink({
        transport: createElectronTransport(agent),
        actions: fakeActions({ onProtocolMismatch: (reason) => void onDesktopProtocolMismatch(reason) }),
        clientId: 'client-aaaa',
        log: quietLog
    });
    setRpcLink(link);
    await link.start();
    return link;
}

afterEach(() => {
    vi.clearAllMocks();
    mocks.updateChecks.length = 0;
    mocks.store = null;
    mocks.statusAfterCheck = 'installing';
    delete (globalThis as any).AppApi;
    delete (window as any).electron;
    delete (window as any).vrcxDesktopAgent;
    delete (window as any).updateService;
});

describe('an app older than its server', () => {
    it('reads the update info through the main process once the link refuses RPCs', async () => {
        const agent = fakeAgent();
        const link = await linkOn(agent);
        const query = agent.connects.at(-1);
        agent.emit({ type: 'open', query });
        agent.emit({
            type: 'close',
            query,
            code: CLOSE_CODES.protocol,
            reason: JSON.stringify({ client: 'older', serverVersion: INFO.serverVersion })
        });

        await vi.waitFor(() => expect(mocks.updateChecks).toHaveLength(1));
        expect(link.state).toBe('versionMismatch');
        expect(await mocks.updateChecks[0]).toEqual(INFO);
        // Settings' Retry takes the same path.
        expect(await updateService.getUpdateInfo({ force: true })).toEqual(INFO);
        expect(agent.getServerUpdateInfo).toHaveBeenCalledTimes(2);
        expect(agent.rpc).not.toHaveBeenCalled();
        await expect(link.rpc('db', 'anything')).rejects.toThrow(/versionMismatch/);
    });

    it('reports a failed read as the check failing', async () => {
        const agent = fakeAgent();
        agent.getServerUpdateInfo.mockResolvedValue({ ok: false, error: 'The server answered 500' } as any);
        const link = await linkOn(agent);
        const query = agent.connects.at(-1);
        agent.emit({ type: 'versionMismatch', query, client: 'older', serverVersion: INFO.serverVersion });

        await vi.waitFor(() => expect(mocks.updateChecks).toHaveLength(1));
        expect(link.state).toBe('versionMismatch');
        await expect(mocks.updateChecks[0]).rejects.toThrow(/update info: The server answered 500/);
        expect(agent.rpc).not.toHaveBeenCalled();
    });

    it('loads the app version first, and says to update by hand when the updater cannot', async () => {
        (globalThis as any).AppApi = { GetVersion: async () => 'VRCX 20261114.10.0' };
        (window as any).electron = { getCanSelfUpdate: async () => false };
        mocks.statusAfterCheck = 'unsupported';
        const agent = fakeAgent();
        const link = await linkOn(agent);
        agent.emit({
            type: 'versionMismatch',
            query: agent.connects.at(-1),
            client: 'older',
            serverVersion: '20261114.11.0'
        });

        await vi.waitFor(() => expect(mocks.toast.error).toHaveBeenCalled());
        expect(mocks.store.appVersion).toBe('VRCX 20261114.10.0');
        expect(mocks.store.canSelfUpdate).toBe(false);
        expect(link.state).toBe('versionMismatch');
        expect(mocks.toast.error).toHaveBeenCalledWith(expect.stringContaining('install the matching version'), {
            id: 'vrcx-sync-version-mismatch',
            duration: Infinity
        });
    });

    it('asks the server over RPC while the link is not in a mismatch', async () => {
        const agent = fakeAgent();
        await linkOn(agent);
        expect(await updateService.getUpdateInfo({ force: true })).toEqual(INFO);
        expect(agent.rpc).toHaveBeenCalledTimes(1);
        expect(agent.getServerUpdateInfo).not.toHaveBeenCalled();
    });
});
