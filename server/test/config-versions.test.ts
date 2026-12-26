/**
 * Config versions on a scratch database with the writer worker: a write that
 * changes a value raises its key's version once, in the same transaction, and
 * is published once that transaction commits; a write of the value already
 * stored changes nothing at all; a write that fails after storing its value
 * leaves neither the value nor the version, and publishes nothing.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConfigMessageBody } from '../src/config-sync.ts';
import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';
import { dispatchRpc } from '../src/rpc.ts';

let dir: string;
let handle: DatabaseHandle;
const published: ConfigMessageBody[] = [];

const version = (key: string) => handle.configVersions.getVersion(key);
const stored = (key: string) => handle.configVersions.readStored(key);

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-config-versions-'));
    handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker',
        publish: (message) => void published.push(message as ConfigMessageBody)
    });
    await migrate(handle);
    // What the migration stored is not the test's to see.
    published.length = 0;
});

afterEach(() => {
    published.length = 0;
    vi.restoreAllMocks();
});

afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('config versions', () => {
    it('creates its table at open', async () => {
        const rows = await handle.sql.Execute("SELECT name FROM sqlite_schema WHERE name = 'config_version'");
        expect(rows).toEqual([['config_version']]);
    });

    it('raises nothing and publishes nothing for a write of the value already stored', async () => {
        await handle.configRepository.setString('VRCX_autoAcceptInviteRequests', 'All');
        const before = await version('VRCX_autoAcceptInviteRequests');
        published.length = 0;
        await handle.configRepository.setString('VRCX_autoAcceptInviteRequests', 'All');
        await runAsRpcClient('client-aaaa1111', () =>
            dispatchRpc(handle, {
                target: 'config',
                method: 'setString',
                args: ['VRCX_autoAcceptInviteRequests', 'All']
            })
        );
        expect(await version('VRCX_autoAcceptInviteRequests')).toBe(before);
        expect(published).toEqual([]);
    });

    it('treats removing a key that is not stored as unchanged', async () => {
        await handle.configRepository.remove('VRCX_neverStored');
        expect(await version('VRCX_neverStored')).toBe(0);
        expect(published).toEqual([]);
    });

    it('raises a changed value once, in any letter case, and publishes it once', async () => {
        await handle.configRepository.setBool('VRCX_hideNicknames', false);
        const before = await version('vrcx_hidenicknames');
        published.length = 0;
        await handle.configRepository.setBool('VRCX_HIDENICKNAMES', true);
        expect(await version('VRCX_hideNicknames')).toBe(before + 1);
        expect(published).toEqual([
            { t: 'config', key: 'VRCX_HIDENICKNAMES', value: true, removed: false, version: before + 1, by: null }
        ]);
    });

    it('raises a removal and keeps the row, so a later write goes on from it', async () => {
        await handle.configRepository.setString('VRCX_removed', 'x');
        const written = await version('VRCX_removed');
        await handle.configRepository.remove('VRCX_removed');
        expect(await version('VRCX_removed')).toBe(written + 1);
        expect(await stored('VRCX_removed')).toBeNull();
        await handle.configRepository.setString('VRCX_removed', 'y');
        expect(await version('VRCX_removed')).toBe(written + 2);
    });

    it("publishes a client's write with its id, and the server's own only for a key clients read", async () => {
        await runAsRpcClient('client-aaaa1111', () =>
            dispatchRpc(handle, { target: 'config', method: 'setString', args: ['VRCX_clientOnly', 'v1'] })
        );
        await handle.configRepository.setString('VRCX_branch', `Build-${Date.now()}`);
        await handle.configRepository.setString('isGameNoVR', `${Date.now()}`);
        expect(published.map((message) => [message.key, message.by])).toEqual([
            ['VRCX_clientOnly', 'client-aaaa1111'],
            ['isGameNoVR', null]
        ]);
    });

    it('stores neither the value nor its version, and publishes nothing, when the write fails after storing', async () => {
        await handle.configRepository.setString('VRCX_crash', 'before');
        const before = await version('VRCX_crash');
        published.length = 0;
        // The version is raised after the value is stored: failing it fails the write between the two.
        const execute = handle.sql.Execute.bind(handle.sql);
        vi.spyOn(handle.sql, 'Execute').mockImplementation((sql, args) =>
            sql.includes('config_version (key, version)')
                ? Promise.reject(new Error('injected failure after the write'))
                : execute(sql, args)
        );
        await expect(handle.configRepository.setString('VRCX_crash', 'after')).rejects.toThrow(/injected failure/);
        const reply = await runAsRpcClient('client-aaaa1111', () =>
            dispatchRpc(handle, { target: 'config', method: 'setString', args: ['VRCX_crash', 'after'] })
        );
        expect(reply).toEqual({ ok: false, error: 'injected failure after the write' });
        vi.restoreAllMocks();
        expect(await stored('VRCX_crash')).toBe('before');
        expect(await version('VRCX_crash')).toBe(before);
        expect(published).toEqual([]);
    });

    it('keeps the last of two writes of one key made without awaiting, when the last puts back the stored value', async () => {
        await handle.configRepository.setString('VRCX_lostUpdate', 'X');
        // Both would read X outside any transaction: the second, back to X, would skip, and A would land last.
        const first = handle.configRepository.setString('vrcx_LostUpdate', 'A');
        const second = handle.configRepository.setString('VRCX_lostUpdate', 'X');
        await Promise.all([first, second]);
        expect(await stored('VRCX_lostUpdate')).toBe('X');
    });

    it('answers a read with the value and its version, and a write with the version after it', async () => {
        await handle.configRepository.setString('VRCX_crash', 'before');
        const read = await dispatchRpc(handle, { target: 'config', method: 'getString', args: ['VRCX_crash', ''] });
        expect(read).toEqual({ ok: true, result: { value: 'before', version: await version('VRCX_crash') } });
        const write = await dispatchRpc(handle, { target: 'config', method: 'setString', args: ['VRCX_crash', 'new'] });
        expect(write).toEqual({ ok: true, result: { version: read.result.version + 1 } });
        expect(
            await dispatchRpc(handle, { target: 'config', method: 'getString', args: ['VRCX_neverStored', 'd'] })
        ).toEqual({ ok: true, result: { value: 'd', version: 0 } });
    });
});

describe('config versions on a direct connection', () => {
    let directDir: string;
    let direct: DatabaseHandle;
    const directPublished: ConfigMessageBody[] = [];

    beforeEach(async () => {
        directDir = mkdtempSync(path.join(tmpdir(), 'vrcx-config-versions-direct-'));
        direct = await openDatabase({
            databasePath: path.join(directDir, 'VRCX.sqlite3'),
            create: true,
            connection: 'direct',
            publish: (message) => void directPublished.push(message as ConfigMessageBody)
        });
        await migrate(direct);
    });

    afterEach(async () => {
        await direct.close();
        rmSync(directDir, { recursive: true, force: true });
    });

    it('stores neither the value nor its version, and publishes nothing, when the write fails after storing', async () => {
        await direct.configRepository.setString('VRCX_directCrash', 'before');
        const before = await direct.configVersions.getVersion('VRCX_directCrash');
        directPublished.length = 0;
        const execute = direct.sql.Execute.bind(direct.sql);
        vi.spyOn(direct.sql, 'Execute').mockImplementation((sql, args) => {
            if (sql.includes('config_version (key, version)')) {
                throw new Error('injected failure after the write');
            }
            return execute(sql, args);
        });
        await expect(direct.configRepository.setString('VRCX_directCrash', 'after')).rejects.toThrow(
            /injected failure/
        );
        vi.restoreAllMocks();
        expect(await direct.configVersions.readStored('VRCX_directCrash')).toBe('before');
        expect(await direct.configVersions.getVersion('VRCX_directCrash')).toBe(before);
        expect(directPublished).toEqual([]);
    });

    it('commits concurrent writes one at a time, each with its own version', async () => {
        const before = await direct.configVersions.getVersion('VRCX_directBurst');
        await Promise.all(['a', 'b', 'c'].map((value) => direct.configRepository.setString('VRCX_directBurst', value)));
        expect(await direct.configVersions.readStored('VRCX_directBurst')).toBe('c');
        expect(await direct.configVersions.getVersion('VRCX_directBurst')).toBe(before + 3);
    });
});
