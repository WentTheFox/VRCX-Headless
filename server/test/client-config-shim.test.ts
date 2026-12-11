/**
 * The client config shims (`client-web/shims/config.ts`, desktop twin): reads
 * are answered from one settings snapshot, writes keep it current, and the
 * reads the snapshot cannot answer go to the server. A write the server
 * refuses must not stay cached, or the client would go on reading a value
 * that was never stored.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpcCall = vi.hoisted(() => vi.fn());
const desktopRpcCall = vi.hoisted(() => vi.fn());
vi.mock('../../client-web/shims/rpc-client.ts', () => ({ rpcCall }));
vi.mock('../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall: desktopRpcCall }));

import { ClientConfigRepository as DesktopConfigRepository } from '../../client-desktop/shims/config.ts';
import { ClientConfigRepository as WebConfigRepository } from '../../client-web/shims/config.ts';
import {
    setHeldRemoteHandler,
    setStaleBaseHandler,
    withConfigWritesMuted
} from '../../client-web/shims/config-repository.ts';
import { IGNORED_CONFIG_WRITE_KEYS, SERVER_WRITTEN_CONFIG_PREFIXES } from '../../shared/protocol/access.ts';
import type { ConfigSnapshotType } from '../../shared/protocol/messages.ts';
import { checkConfigWrite } from '../src/rpc-access.ts';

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
    desktopRpcCall.mockReset();
});

// The two clients' repositories share one implementation and differ only in the transport they send through, so
// the behaviour is tested once, on the web client's, and the desktop's wiring below.
const Repository = WebConfigRepository;

describe('config shim', () => {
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

    // Per-key reads go to the same server over the same link, so a snapshot that failed is asked for again by the
    // next read rather than replaced by one request per read for the rest of the session.
    it('fails the reads waiting for a failed snapshot, and asks for it again on the next read', async () => {
        const config = new Repository();
        rpcCall.mockImplementation(async () => {
            throw new Error('offline');
        });
        await expect(Promise.all([config.getString('a', ''), config.getBool('b', false)])).rejects.toThrow('offline');
        expect(calls('snapshot')).toHaveLength(1);
        serve({ a: { value: 'stored a', version: 1 } });
        expect(await config.getString('a', '')).toBe('stored a');
        expect(await config.getBool('b', false)).toBe(false);
        expect(calls('snapshot')).toHaveLength(2);
        expect(calls('getString')).toHaveLength(0);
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

    // A client left open across a database import or restore: the server restarts (a new epoch) with versions
    // that start again lower, and the resync's snapshot must still give the new database's settings. Within one
    // epoch the version rule holds.
    it("shows a replaced database's settings after a resync in a new epoch, though their versions are lower", async () => {
        const config = new Repository();
        serve({ vrcx_a: { value: 'old', version: 7 }, vrcx_gone: { value: 'x', version: 3 } });
        expect(await config.getString('VRCX_a', '')).toBe('old');
        expect(await config.refreshSnapshot('epoch-1')).toEqual([]);
        serve({ vrcx_a: { value: 'older', version: 6 }, vrcx_gone: { value: 'x', version: 3 } });
        expect(await config.refreshSnapshot('epoch-1')).toEqual([]);
        expect(await config.getString('VRCX_a', '')).toBe('old');
        serve({ vrcx_a: { value: 'imported', version: 0 } });
        expect(await config.refreshSnapshot('epoch-2')).toEqual([
            { key: 'vrcx_a', removed: false, value: 'imported' },
            { key: 'vrcx_gone', removed: true }
        ]);
        expect(await config.getString('VRCX_a', '')).toBe('imported');
        expect(await config.getString('VRCX_gone', 'none')).toBe('none');
        expect(config.applyRemote('VRCX_a', false, true, 'changed', 1)).toBe(true);
        expect(await config.getString('VRCX_a', '')).toBe('changed');
        expect(calls('getString')).toHaveLength(0);
    });

    // The first read's snapshot and a resync's can be on their way at once. A write this client makes after the
    // first has loaded, and before the resync's (read from the server before that write) loads, must survive it:
    // the client never gets its own write back as a config message, so nothing else would restore it.
    it('keeps its own write made while an overlapping resync snapshot is on its way', async () => {
        const config = new Repository();
        const answers: ((reply: unknown) => void)[] = [];
        rpcCall.mockImplementation(async (_target, method) =>
            method === 'snapshot' ? new Promise((resolve) => answers.push(resolve)) : { version: 2 }
        );
        const firstRead = config.getString('VRCX_a', '');
        const resync = config.refreshSnapshot('epoch-1');
        await vi.waitFor(() => expect(answers).toHaveLength(2));
        answers[0]({ keys: { vrcx_a: { value: 'old', version: 1 } } });
        expect(await firstRead).toBe('old');
        await config.setString('VRCX_a', 'mine');
        answers[1]({ keys: { vrcx_a: { value: 'old', version: 1 } } });
        await resync;
        expect(await config.getString('VRCX_a', '')).toBe('mine');
        expect(config.versionOf('VRCX_a')).toBe(2);
    });

    // A resync that failed in a new epoch is retried; the retry is still in that epoch and must still replace.
    it('replaces on the retry of a resync whose snapshot failed in a new epoch', async () => {
        const config = new Repository();
        serve({ vrcx_a: { value: 'old', version: 7 } });
        expect(await config.getString('VRCX_a', '')).toBe('old');
        expect(await config.refreshSnapshot('epoch-1')).toEqual([]);
        rpcCall.mockImplementation(async () => {
            throw new Error('offline');
        });
        await expect(config.refreshSnapshot('epoch-2')).rejects.toThrow('offline');
        expect(await config.getString('VRCX_a', '')).toBe('old');
        serve({ vrcx_a: { value: 'imported', version: 0 } });
        expect(await config.refreshSnapshot('epoch-2')).toEqual([{ key: 'vrcx_a', removed: false, value: 'imported' }]);
        expect(await config.getString('VRCX_a', '')).toBe('imported');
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

    // The server answers a write to these ok and stores nothing; the client must go on reading what the server
    // kept, not the value it sent. The keys come from the server's own rule, so a key the server starts ignoring
    // is covered here too.
    it.each([...IGNORED_CONFIG_WRITE_KEYS, ...SERVER_WRITTEN_CONFIG_PREFIXES.map((prefix) => `${prefix}usr_a`)])(
        'keeps the server value of %s after a write, which the server ignores',
        async (key) => {
            expect(checkConfigWrite('setString', key)).toBe('ignore');
            const config = new Repository();
            serve({ [key.toLowerCase()]: { value: 'kept', version: 4 } }, () => ({ version: 4 }));
            expect(await config.getString(key, '')).toBe('kept');
            await config.setString(key, 'sent');
            expect(await config.getString(key, '')).toBe('kept');
            expect(calls('getString')).toHaveLength(0);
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

    // A key whose read replies stay older than the version held must not be read again for ever: after three
    // replies the server's answer is taken, with its version as the base of the next write.
    it("takes the server's answer after three replies older than the version held", async () => {
        const config = new Repository();
        serve({ vrcx_autostatechangegroups: { version: 2 } }, (method) =>
            method === 'getString' ? { value: '["server"]', version: 1 } : { version: 2 }
        );
        expect(await config.getString('VRCX_autoStateChangeGroups', '[]')).toBe('["server"]');
        expect(calls('getString')).toHaveLength(3);
        await config.setString('VRCX_autoStateChangeGroups', '["mine"]');
        expect(rpcCall).toHaveBeenLastCalledWith('config', 'setString', ['VRCX_autoStateChangeGroups', '["mine"]'], {
            base: 1
        });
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

// Writes of one key go one after another: a whole-value write's base is the version the write before it stored, and
// a retried write cannot land after a later one.
describe('writes of one key', () => {
    it('sends the second whole-value write after the first, with the version the first stored as its base', async () => {
        const config = new Repository();
        const answers: ((reply: unknown) => void)[] = [];
        serve(
            { sharedfeedfilters: { value: '["a"]', version: 1 } },
            () => new Promise((resolve) => answers.push(resolve))
        );
        await config.getString('sharedFeedFilters', '{}');
        const first = config.setString('sharedFeedFilters', '["b"]');
        const second = config.setString('sharedFeedFilters', '["c"]');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(1));
        // The later value is shown while both are on their way.
        expect(await config.getString('sharedFeedFilters', '{}')).toBe('["c"]');
        answers[0]({ version: 2 });
        await first;
        // The first write's reply moves only the version: the value shown stays the later one.
        expect(await config.getString('sharedFeedFilters', '{}')).toBe('["c"]');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(2));
        expect(calls('setString')[1]).toEqual(['config', 'setString', ['sharedFeedFilters', '["c"]'], { base: 2 }]);
        answers[1]({ version: 3 });
        await second;
        expect(await config.getString('sharedFeedFilters', '{}')).toBe('["c"]');
        expect(config.versionOf('sharedFeedFilters')).toBe(3);
    });

    it('drops a whole-value write made on top of one the server refused as stale', async () => {
        const config = new Repository();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let refuse: (err: unknown) => void = () => {};
        serve(
            { sharedfeedfilters: { value: '["a"]', version: 1 } },
            () => new Promise((_, reject) => (refuse = reject))
        );
        await config.getString('sharedFeedFilters', '{}');
        const first = config.setString('sharedFeedFilters', '["a","b"]');
        const second = config.setString('sharedFeedFilters', '["a","b","c"]');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(1));
        refuse(Object.assign(new Error('staleBase'), { code: 'staleBase', current: { value: '["x"]', version: 2 } }));
        await first;
        await second;
        expect(calls('setString')).toHaveLength(1);
        expect(await config.getString('sharedFeedFilters', '{}')).toBe('["x"]');
    });

    it('sends a later single-value write after an earlier one still on its way', async () => {
        const config = new Repository();
        const answers: ((reply: unknown) => void)[] = [];
        serve({}, () => new Promise((resolve) => answers.push(resolve)));
        const first = config.setString('VRCX_autoAcceptInviteRequests', 'All');
        const second = config.setString('VRCX_autoAcceptInviteRequests', 'Off');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(1));
        await Promise.resolve();
        expect(calls('setString')).toHaveLength(1);
        answers[0]({ version: 1 });
        await first;
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(2));
        answers[1]({ version: 2 });
        await second;
        expect(await config.getString('VRCX_autoAcceptInviteRequests', '')).toBe('Off');
    });

    it("shows another device's change heard during a write once the write is stored, if the server stored it later", async () => {
        const config = new Repository();
        const held = vi.fn();
        setHeldRemoteHandler(held);
        let answer: (reply: unknown) => void = () => {};
        serve({ vrcx_a: { value: 'old', version: 1 } }, () => new Promise((resolve) => (answer = resolve)));
        await config.getString('VRCX_a', '');
        const write = config.setString('VRCX_a', 'mine');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(1));
        // Not applied over this client's write yet: the server may store the write after it.
        expect(config.applyRemote('VRCX_a', false, true, 'theirs', 3)).toBe(false);
        expect(await config.getString('VRCX_a', '')).toBe('mine');
        answer({ version: 2 });
        await write;
        await vi.waitFor(() => expect(held).toHaveBeenCalledWith('VRCX_a', false, 'theirs'));
        expect(await config.getString('VRCX_a', '')).toBe('theirs');
        setHeldRemoteHandler(null);
    });

    it("keeps its own value when another device's change heard during the write was stored before it", async () => {
        const config = new Repository();
        const held = vi.fn();
        setHeldRemoteHandler(held);
        let answer: (reply: unknown) => void = () => {};
        serve({ vrcx_a: { value: 'old', version: 1 } }, () => new Promise((resolve) => (answer = resolve)));
        await config.getString('VRCX_a', '');
        const write = config.setString('VRCX_a', 'mine');
        await vi.waitFor(() => expect(calls('setString')).toHaveLength(1));
        config.applyRemote('VRCX_a', false, true, 'theirs', 2);
        answer({ version: 3 });
        await write;
        await Promise.resolve();
        expect(held).not.toHaveBeenCalled();
        expect(await config.getString('VRCX_a', '')).toBe('mine');
        setHeldRemoteHandler(null);
    });

    // Applying another device's change awaits; a change the person makes meanwhile, to the same setting, is theirs.
    it('keeps local only the writes of the value being applied', async () => {
        const config = new Repository();
        serve({}, () => ({ version: 5 }));
        await withConfigWritesMuted(
            'VRCX_a',
            async () => {
                await config.setString('VRCX_a', 'applied');
                await config.setString('VRCX_a', 'person');
            },
            'applied'
        );
        expect(calls('setString')).toEqual([['config', 'setString', ['VRCX_a', 'person']]]);
    });
});

describe('desktop config shim', () => {
    it("sends through the desktop app's own transport, with a write's base", async () => {
        const config = new DesktopConfigRepository();
        desktopRpcCall.mockImplementation(async (_target, method) =>
            method === 'snapshot' ? { keys: { sharedfeedfilters: { value: '{}', version: 3 } } } : { version: 4 }
        );
        expect(await config.getString('sharedFeedFilters', '')).toBe('{}');
        await config.setString('sharedFeedFilters', '{"a":1}');
        expect(desktopRpcCall).toHaveBeenCalledWith('config', 'snapshot', []);
        expect(desktopRpcCall).toHaveBeenLastCalledWith('config', 'setString', ['sharedFeedFilters', '{"a":1}'], {
            base: 3
        });
        expect(rpcCall).not.toHaveBeenCalled();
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
        desktopRpcCall.mockImplementation(async () => ({ keys: { vrcx_a: { value: 'x', version: 1 } } }));
        expect(await repository.getString('VRCX_a', '')).toBe('x');
        expect(desktopRpcCall).toHaveBeenCalledWith('config', 'snapshot', []);
    });

    it("keeps upstream's repository in local mode", async () => {
        const { default: repository, ConfigRepository } = await dispatched('local');
        expect(repository).toBeInstanceOf(ConfigRepository);
    });
});
