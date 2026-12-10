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
import { setStaleBaseHandler } from '../../client-web/shims/config-repository.ts';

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
    it('returns only the value of a read reply, and keeps its version', async () => {
        const config = new Repository();
        rpcCall.mockResolvedValue({ value: '["g"]', version: 4 });
        expect(await config.getString('VRCX_autoStateChangeGroups', '[]')).toBe('["g"]');
        expect(config.versionOf('vrcx_autostatechangegroups')).toBe(4);
        rpcCall.mockResolvedValue({ version: 5 });
        await config.setString('VRCX_autoStateChangeGroups', '["h"]');
        expect(config.versionOf('VRCX_autoStateChangeGroups')).toBe(5);
    });

    it('sends the version it read as base for a whole-value key, and none for a single value', async () => {
        const config = new Repository();
        rpcCall.mockResolvedValue({ value: '[]', version: 7 });
        await config.getString('VRCX_autoAcceptInviteGroups', '[]');
        await config.getString('VRCX_autoAcceptInviteRequests', 'Off');
        rpcCall.mockResolvedValue({ version: 8 });
        await config.setString('VRCX_autoAcceptInviteGroups', '["grp"]');
        await config.setString('VRCX_autoAcceptInviteRequests', 'All');
        expect(rpcCall).toHaveBeenCalledWith('config', 'setString', ['VRCX_autoAcceptInviteGroups', '["grp"]'], {
            base: 7
        });
        expect(rpcCall).toHaveBeenLastCalledWith('config', 'setString', ['VRCX_autoAcceptInviteRequests', 'All']);
    });

    it('ignores a message older than, or as old as, the version it holds', async () => {
        const config = new Repository();
        rpcCall.mockResolvedValue({ value: 'v3', version: 3 });
        await config.getString('k', '');
        expect(config.applyRemote('k', false, true, 'v2', 2)).toBe(false);
        expect(config.applyRemote('k', false, true, 'v3 again', 3)).toBe(false);
        expect(await config.getString('k', '')).toBe('v3');
        expect(config.applyRemote('k', false, true, 'v4', 4)).toBe(true);
        expect(await config.getString('k', '')).toBe('v4');
        expect(config.versionOf('k')).toBe(4);
    });

    it('returns the newer value when a read reply arrives older than a change applied meanwhile', async () => {
        const config = new Repository();
        let answer: (reply: unknown) => void;
        rpcCall.mockImplementation((_target, method) =>
            method === 'getString' ? new Promise((resolve) => (answer = resolve)) : Promise.resolve({ version: 3 })
        );
        const read = config.getString('VRCX_autoAcceptInviteGroups', '[]');
        await Promise.resolve();
        expect(config.applyRemote('VRCX_autoAcceptInviteGroups', false, true, '["theirs"]', 2)).toBe(true);
        answer({ value: '["old"]', version: 1 });
        expect(await read).toBe('["theirs"]');
        expect(await config.getString('VRCX_autoAcceptInviteGroups', '[]')).toBe('["theirs"]');
        await config.setString('VRCX_autoAcceptInviteGroups', '["theirs","mine"]');
        expect(rpcCall).toHaveBeenLastCalledWith(
            'config',
            'setString',
            ['VRCX_autoAcceptInviteGroups', '["theirs","mine"]'],
            { base: 2 }
        );
    });

    it('reads again when a reply is older than a removal applied meanwhile', async () => {
        const config = new Repository();
        let answerFirst: (reply: unknown) => void;
        rpcCall.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
        rpcCall.mockImplementation(async () => ({ value: '[]', version: 2 }));
        const read = config.getString('VRCX_autoStateChangeGroups', '[]');
        await Promise.resolve();
        config.applyRemote('VRCX_autoStateChangeGroups', true, false, undefined, 2);
        answerFirst({ value: '["old"]', version: 1 });
        expect(await read).toBe('[]');
        expect(rpcCall).toHaveBeenCalledTimes(2);
    });

    it("takes the server's value when a whole-value write was stale, and does not fail the setter", async () => {
        const config = new Repository();
        const handler = vi.fn();
        setStaleBaseHandler(handler);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        rpcCall.mockImplementation(async (_target, method) => {
            if (method === 'getString') {
                return { value: '["old"]', version: 1 };
            }
            throw Object.assign(new Error('staleBase'), {
                code: 'staleBase',
                current: { value: '["theirs"]', version: 2 }
            });
        });
        await config.getString('sharedFeedFilters', '{}');
        await config.setString('sharedFeedFilters', '["mine"]');
        expect(await config.getString('sharedFeedFilters', '{}')).toBe('["theirs"]');
        expect(config.versionOf('sharedFeedFilters')).toBe(2);
        expect(handler).toHaveBeenCalledWith('sharedFeedFilters', { value: '["theirs"]', version: 2 });
        setStaleBaseHandler(null);
    });
});
