/**
 * The client config shims (`client-web/shims/config.ts`, desktop twin) keep a
 * write-through cache. A write the server refuses must not stay in it, or the
 * client would go on reading a value that was never stored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpcCall = vi.hoisted(() => vi.fn());
vi.mock('../../client-web/shims/rpc-client.ts', () => ({ rpcCall }));
vi.mock('../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall }));

import { ClientConfigRepository as DesktopConfigRepository } from '../../client-desktop/shims/config.ts';
import { ClientConfigRepository as WebConfigRepository } from '../../client-web/shims/config.ts';

beforeEach(() => {
    rpcCall.mockReset();
});

describe.each([
    ['web', WebConfigRepository],
    ['desktop', DesktopConfigRepository]
])('%s config shim', (_name, Repository) => {
    it('clears its cache, returning each read it held so it can be checked again', async () => {
        const config = new Repository();
        rpcCall.mockResolvedValue('old');
        await config.getString('a', '');
        await config.getBool('b', false);
        await config.setInt('c', 3);
        const reads = config.clearCache();
        expect(reads).toEqual(
            expect.arrayContaining([
                { method: 'getString', key: 'a', defaultValue: '', value: 'old' },
                { method: 'getBool', key: 'b', defaultValue: false, value: 'old' },
                { method: 'getInt', key: 'c', defaultValue: null, value: 3 }
            ])
        );
        rpcCall.mockClear();
        rpcCall.mockResolvedValue('new');
        expect(await config.getString('a', '')).toBe('new');
        expect(await config.getInt('c')).toBe('new');
        expect(rpcCall).toHaveBeenCalledTimes(2);
        expect(config.clearCache()).toHaveLength(2);
    });

    it('rethrows a refused write and asks the server on the next read', async () => {
        const config = new Repository();
        rpcCall.mockImplementation(async (_target, method) => {
            if (method === 'setString') {
                throw new Error('Config key is read-only: VRCX_forkUpdateRepo');
            }
            return 'stored/repo';
        });

        await expect(config.setString('VRCX_forkUpdateRepo', 'attacker/repo')).rejects.toThrow(/read-only/);
        expect(await config.getString('VRCX_forkUpdateRepo', '')).toBe('stored/repo');
        expect(rpcCall).toHaveBeenLastCalledWith('config', 'getString', ['VRCX_forkUpdateRepo', '']);
    });

    it.each(['enablePrimaryPassword', 'VRCX_databaseVersion'])(
        'asks the server for %s after a write, which it may ignore',
        async (key) => {
            const config = new Repository();
            rpcCall.mockImplementation(async (_target, method) => (method.startsWith('get') ? 'server value' : null));

            await config.setBool(key, true);
            expect(await config.getBool(key, false)).toBe('server value');
            expect(await config.getBool(key, false)).toBe('server value');
            expect(rpcCall.mock.calls.filter(([, method]) => method === 'getBool')).toHaveLength(2);

            config.applyRemote(key, false, true, true);
            expect(await config.getBool(key, false)).toBe('server value');
        }
    );

    it('sends every savedCredentials read to the server, which merges writes into its own copy', async () => {
        const config = new Repository();
        rpcCall.mockImplementation(async (_target, method) => (method === 'getString' ? '{"merged":true}' : null));

        await config.setString('savedCredentials', '{"written":true}');
        expect(await config.getString('savedCredentials', '{}')).toBe('{"merged":true}');
        expect(await config.getString('SavedCredentials', '{}')).toBe('{"merged":true}');
        expect(rpcCall.mock.calls.filter(([, method]) => method === 'getString')).toHaveLength(2);
    });

    it('still serves an accepted write from the cache', async () => {
        const config = new Repository();
        rpcCall.mockResolvedValue(undefined);

        await config.setString('k', 'v');
        expect(await config.getString('k', '')).toBe('v');
        expect(rpcCall).toHaveBeenCalledTimes(1);
    });
});
