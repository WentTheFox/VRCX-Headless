/**
 * The client config shims (`client-web/shims/config.ts`, desktop twin): reads
 * are answered from one settings snapshot, writes keep it current, and the
 * reads the snapshot cannot answer go to the server. A write the server
 * refuses must not stay cached, or the client would go on reading a value
 * that was never stored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpcCall = vi.hoisted(() => vi.fn());
vi.mock('../../client-web/shims/rpc-client.ts', () => ({ rpcCall }));
vi.mock('../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall }));

import { ClientConfigRepository as DesktopConfigRepository } from '../../client-desktop/shims/config.ts';
import { ClientConfigRepository as WebConfigRepository } from '../../client-web/shims/config.ts';
import { setStaleBaseHandler } from '../../client-web/shims/config-repository.ts';
import type { ConfigSnapshotType } from '../../shared/protocol/messages.ts';

type Keys = ConfigSnapshotType['keys'];

/** Answers `config.snapshot` with `keys`, and every other call with `other`. */
function serve(keys: Keys, other: (method: string, args: any[], extra?: unknown) => unknown = () => null) {
    rpcCall.mockImplementation(async (_target, method, args, extra) =>
        method === 'snapshot' ? { keys } : other(method, args, extra)
    );
}

const calls = (method: string) => rpcCall.mock.calls.filter(([, called]) => called === method);

beforeEach(() => {
    rpcCall.mockReset();
});

describe.each([
    ['web', WebConfigRepository],
    ['desktop', DesktopConfigRepository]
])('%s config shim', (_name, Repository) => {
    it('makes one snapshot call for any number of concurrent reads, and no per-key call', async () => {
        const config = new Repository();
        serve({ vrcx_a: { value: 'x', version: 1 }, vrcx_b: { value: 'true', version: 2 } });
        const reads = await Promise.all([
            config.getString('VRCX_a', ''),
            config.getBool('VRCX_b', false),
            config.getInt('VRCX_missing', 7),
            config.getString('vrcx_a', '')
        ]);
        expect(reads).toEqual(['x', true, 7, 'x']);
        expect(rpcCall).toHaveBeenCalledTimes(1);
        expect(rpcCall).toHaveBeenCalledWith('config', 'snapshot', []);
    });

    it('reads a value over the inline limit and the saved logins from the server every time', async () => {
        const config = new Repository();
        serve({ vrcx_big: { version: 3 }, savedcredentials: { value: '{}', version: 1 } }, (method, args) => ({
            value: `${method}:${args[0]}`,
            version: args[0] === 'VRCX_big' ? 3 : 1
        }));
        for (let round = 0; round < 2; round += 1) {
            // oxlint-disable-next-line no-await-in-loop -- each round reads after the one before
            expect(await config.getString('VRCX_big', '')).toBe('getString:VRCX_big');
            // oxlint-disable-next-line no-await-in-loop -- as above
            expect(await config.getString('savedCredentials', '{}')).toBe('getString:savedCredentials');
        }
        expect(calls('getString')).toHaveLength(4);
    });

    it('reads each key from the server, logging once, when the snapshot fails', async () => {
        const config = new Repository();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        rpcCall.mockImplementation(async (_target, method, args) => {
            if (method === 'snapshot') {
                throw new Error('offline');
            }
            return { value: `server ${args[0]}`, version: 1 };
        });
        expect(await config.getString('a', '')).toBe('server a');
        expect(await config.getString('a', '')).toBe('server a');
        expect(calls('snapshot')).toHaveLength(1);
        expect(calls('getString')).toHaveLength(2);
        expect(warn).toHaveBeenCalledOnce();
        warn.mockRestore();
    });

    it('takes the snapshot again on a resync, and lists what changed', async () => {
        const config = new Repository();
        serve({ vrcx_a: { value: 'old', version: 1 }, vrcx_b: { value: 'same', version: 1 } });
        expect(await config.getString('VRCX_a', '')).toBe('old');
        serve({
            vrcx_a: { value: 'new', version: 2 },
            vrcx_b: { value: 'same', version: 1 },
            vrcx_c: { value: 'c', version: 1 }
        });
        expect(await config.refreshSnapshot()).toEqual([
            { key: 'vrcx_a', removed: false, value: 'new' },
            { key: 'vrcx_c', removed: false, value: 'c' }
        ]);
        expect(await config.getString('VRCX_a', '')).toBe('new');
    });

    it('serves its own write as stored, under any letter case and through any getter', async () => {
        const config = new Repository();
        serve({}, () => ({ version: 1 }));
        await config.setBool('VRCX_X', true);
        expect(await config.getString('vrcx_x', '')).toBe('true');
        expect(await config.getBool('Vrcx_X', false)).toBe(true);
        await config.setObject('VRCX_obj', { a: 1 });
        const first = await config.getObject('vrcx_obj', null);
        expect(first).toEqual({ a: 1 });
        // A fresh object each read, as upstream's getter parses each time.
        expect(await config.getObject('vrcx_obj', null)).not.toBe(first);
        await config.remove('VRCX_X');
        expect(await config.getString('vrcx_x', 'gone')).toBe('gone');
        expect(calls('getString')).toHaveLength(0);
    });

    it('rethrows a refused write and asks the server on the next read', async () => {
        const config = new Repository();
        serve({ vrcx_forkupdaterepo: { value: 'stored/repo', version: 1 } }, (method) => {
            if (method === 'setString') {
                throw new Error('Config key is read-only: VRCX_forkUpdateRepo');
            }
            return { value: 'stored/repo', version: 1 };
        });

        expect(await config.getString('VRCX_forkUpdateRepo', '')).toBe('stored/repo');
        await expect(config.setString('VRCX_forkUpdateRepo', 'attacker/repo')).rejects.toThrow(/read-only/);
        expect(await config.getString('VRCX_forkUpdateRepo', '')).toBe('stored/repo');
        expect(rpcCall).toHaveBeenLastCalledWith('config', 'getString', ['VRCX_forkUpdateRepo', '']);
    });

    it.each(['enablePrimaryPassword', 'VRCX_databaseVersion'])(
        'keeps the server value of %s after a write, which the server ignores',
        async (key) => {
            const config = new Repository();
            serve({ [key.toLowerCase()]: { value: 'false', version: 0 } }, () => ({ version: 0 }));
            await config.setBool(key, true);
            expect(await config.getBool(key, true)).toBe(false);
            expect(calls('getBool')).toHaveLength(0);
        }
    );

    it('sends every savedCredentials read to the server, which merges writes into its own copy', async () => {
        const config = new Repository();
        serve({}, (method) => (method === 'getString' ? '{"merged":true}' : null));

        await config.setString('savedCredentials', '{"written":true}');
        expect(await config.getString('savedCredentials', '{}')).toBe('{"merged":true}');
        expect(await config.getString('SavedCredentials', '{}')).toBe('{"merged":true}');
        expect(calls('getString')).toHaveLength(2);
    });

    it('keeps the version of a write reply', async () => {
        const config = new Repository();
        serve({ vrcx_autostatechangegroups: { value: '["g"]', version: 4 } }, () => ({ version: 5 }));
        expect(await config.getString('VRCX_autoStateChangeGroups', '[]')).toBe('["g"]');
        expect(config.versionOf('vrcx_autostatechangegroups')).toBe(4);
        await config.setString('VRCX_autoStateChangeGroups', '["h"]');
        expect(config.versionOf('VRCX_autoStateChangeGroups')).toBe(5);
    });

    it("sends the snapshot's version as base for a whole-value key, and none for a single value", async () => {
        const config = new Repository();
        serve({ vrcx_autoacceptinvitegroups: { value: '[]', version: 7 } }, () => ({ version: 8 }));
        await config.setString('VRCX_autoAcceptInviteGroups', '["grp"]');
        await config.setString('VRCX_autoAcceptInviteRequests', 'All');
        await config.setString('sharedFeedFilters', '{}');
        expect(rpcCall).toHaveBeenCalledWith('config', 'setString', ['VRCX_autoAcceptInviteGroups', '["grp"]'], {
            base: 7
        });
        expect(rpcCall).toHaveBeenCalledWith('config', 'setString', ['VRCX_autoAcceptInviteRequests', 'All']);
        // Never stored: version 0.
        expect(rpcCall).toHaveBeenLastCalledWith('config', 'setString', ['sharedFeedFilters', '{}'], { base: 0 });
    });

    it('ignores a message older than, or as old as, the version it holds', async () => {
        const config = new Repository();
        serve({ k: { value: 'v3', version: 3 } });
        expect(await config.getString('k', '')).toBe('v3');
        expect(config.applyRemote('k', false, true, 'v2', 2)).toBe(false);
        expect(config.applyRemote('k', false, true, 'v3 again', 3)).toBe(false);
        expect(await config.getString('k', '')).toBe('v3');
        expect(config.applyRemote('K', false, true, 'v4', 4)).toBe(true);
        expect(await config.getString('k', '')).toBe('v4');
        expect(config.versionOf('k')).toBe(4);
    });

    it('stores a message value as its setter stored it', async () => {
        const config = new Repository();
        serve({});
        config.applyRemote('VRCX_flag', false, true, true, 1);
        config.applyRemote('VRCX_list', false, true, ['a'], 1);
        expect(await config.getString('VRCX_flag', '')).toBe('true');
        expect(await config.getArray('VRCX_list', [])).toEqual(['a']);
    });

    it('returns the newer value when a read reply arrives older than a change applied meanwhile', async () => {
        const config = new Repository();
        let answer: (reply: unknown) => void;
        serve({ vrcx_autoacceptinvitegroups: { version: 1 } }, (method) =>
            method === 'getString' ? new Promise((resolve) => (answer = resolve)) : { version: 3 }
        );
        const read = config.getString('VRCX_autoAcceptInviteGroups', '[]');
        await vi.waitFor(() => expect(calls('getString')).toHaveLength(1));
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

    it('reads again when a reply is older than a change it holds no value for', async () => {
        const config = new Repository();
        let answerFirst: (reply: unknown) => void;
        let reads = 0;
        serve({ vrcx_autostatechangegroups: { version: 1 } }, () => {
            reads += 1;
            return reads === 1 ? new Promise((resolve) => (answerFirst = resolve)) : { value: '[]', version: 2 };
        });
        const read = config.getString('VRCX_autoStateChangeGroups', '[]');
        await vi.waitFor(() => expect(reads).toBe(1));
        config.applyRemote('VRCX_autoStateChangeGroups', false, false, undefined, 2);
        answerFirst({ value: '["old"]', version: 1 });
        expect(await read).toBe('[]');
        expect(reads).toBe(2);
    });

    it("takes the server's value when a whole-value write was stale, and does not fail the setter", async () => {
        const config = new Repository();
        const handler = vi.fn();
        setStaleBaseHandler(handler);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        serve({ sharedfeedfilters: { value: '["old"]', version: 1 } }, () => {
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

describe('desktop config dispatch', () => {
    async function dispatched(mode: string) {
        vi.resetModules();
        globalThis.vrcxDesktopAgent = { mode } as any;
        try {
            return await import('../../client-desktop/shims/config-dispatch.ts');
        } finally {
            delete globalThis.vrcxDesktopAgent;
        }
    }

    it('uses the snapshot-backed repository in headless mode', async () => {
        const { default: repository, ClientConfigRepository } = await dispatched('headless');
        expect(repository).toBeInstanceOf(ClientConfigRepository);
        serve({ vrcx_a: { value: 'x', version: 1 } });
        expect(await repository.getString('VRCX_a', '')).toBe('x');
        expect(rpcCall).toHaveBeenCalledWith('config', 'snapshot', []);
    });

    it("keeps upstream's repository in local mode", async () => {
        const { default: repository, ConfigRepository } = await dispatched('local');
        expect(repository).toBeInstanceOf(ConfigRepository);
    });
});
