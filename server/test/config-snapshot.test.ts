/**
 * The settings snapshot (`config.snapshot`) on a scratch database with the
 * writer worker: it reads every key as a client's getter does, keeps back
 * what a getter keeps back, and gives each key its version, a removed key
 * included.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TYPED_READS } from '../../shared/link/config-cache.ts';
import { ConfigSnapshot, MAX_INLINE_VALUE_BYTES, MAX_SNAPSHOT_KEY_LENGTH } from '../../shared/protocol/messages.ts';
import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import { buildConfigSnapshot } from '../src/http/config-snapshot.ts';
import { log } from '../src/log.ts';
import { readConfigForClient, SERVER_ONLY_CONFIG_KEYS } from '../src/rpc-access.ts';
import { dispatchRpc } from '../src/rpc.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';

let dir: string;
let handle: DatabaseHandle;

const SAVED = JSON.stringify({
    usr_a: {
        user: { id: 'usr_a', displayName: 'Display usr_a' },
        loginParams: { username: 'alpha', password: 'fixture-pw-a', endpoint: '', websocket: '' },
        cookies: 'fixture-cookie-blob'
    }
});

/** Stores a value as an older server or another tool left it: no version row. */
async function storeUnversioned(key: string, value: string | null) {
    await handle.sql.ExecuteNonQuery('INSERT OR REPLACE INTO configs (key, value) VALUES (@key, @value)', {
        '@key': `config:${key}`,
        '@value': value
    });
}

/**
 * The snapshot's keys as the server sends them. Checked against the schema, but not taken from the parse, which
 * would strip a field an entry should not have carried.
 */
async function snapshot() {
    const reply = await buildConfigSnapshot(handle);
    ConfigSnapshot.parse(reply);
    return reply.keys;
}

beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-config-snapshot-'));
    handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker'
    });
    await migrate(handle);
});

afterEach(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('buildConfigSnapshot', () => {
    /** A key written twice, so at version 2 */
    const storePlain = async () => {
        await handle.configRepository.setString('VRCX_snapshotPlain', 'first');
        await handle.configRepository.setString('VRCX_snapshotPlain', 'second');
    };

    it('strips the stored prefix and gives a key its version', async () => {
        await storePlain();
        const keys = await snapshot();
        expect(keys.vrcx_snapshotplain).toEqual({ value: 'second', version: 2 });
        expect(Object.keys(keys).some((key) => key.startsWith('config:'))).toBe(false);
    });

    it('reads a key never versioned as version 0', async () => {
        await storeUnversioned('vrcx_snapshotunversioned', 'old');
        expect((await snapshot()).vrcx_snapshotunversioned).toEqual({ value: 'old', version: 0 });
    });

    // A server secret in the snapshot would reach every client at connect. A row stored in another letter case
    // (by another tool: upstream lowercases every key) must be kept back too.
    it('leaves every server-only key out, whatever its letter case', async () => {
        for (const [index, key] of SERVER_ONLY_CONFIG_KEYS.entries()) {
            // oxlint-disable-next-line no-await-in-loop -- one row after another
            await handle.configRepository.setString(key, `server-only-${index}`);
            // oxlint-disable-next-line no-await-in-loop -- as above
            await storeUnversioned(key.toUpperCase(), `server-only-upper-${index}`);
        }
        const keys = await snapshot();
        for (const key of SERVER_ONLY_CONFIG_KEYS) {
            expect(keys).not.toHaveProperty(key.toLowerCase());
        }
        expect(JSON.stringify(keys)).not.toContain('server-only');
    });

    it('gives the saved logins exactly as the getter reads them, redacted', async () => {
        await handle.configRepository.setString('savedCredentials', SAVED);
        const entry = (await snapshot()).savedcredentials as { value: string };
        const getter = await readConfigForClient(handle.configRepository, 'getString', 'savedCredentials', null);
        expect(entry.value).toBe(getter);
        expect(entry.value).toContain(PASSWORD_PLACEHOLDER);
        expect(entry.value).not.toContain('fixture-pw-a');
        expect(entry.value).not.toContain('fixture-cookie-blob');
    });

    it("reads the primary-password flag as 'false' when it is stored on", async () => {
        await storeUnversioned('enableprimarypassword', 'true');
        expect((await snapshot()).enableprimarypassword).toEqual({ value: 'false', version: 0 });
    });

    it('keeps the entry and version of a value over the inline limit, without the value', async () => {
        await handle.configRepository.setString('VRCX_snapshotLarge', 'x'.repeat(MAX_INLINE_VALUE_BYTES + 1));
        await handle.configRepository.setString('VRCX_snapshotAtLimit', 'x'.repeat(MAX_INLINE_VALUE_BYTES));
        const keys = await snapshot();
        expect(keys.vrcx_snapshotlarge).toEqual({ version: 1 });
        expect((keys.vrcx_snapshotatlimit as { value: string }).value).toHaveLength(MAX_INLINE_VALUE_BYTES);
    });

    it('lists a removed key as a tombstone with its version', async () => {
        await handle.configRepository.setString('VRCX_snapshotRemoved', 'here');
        await handle.configRepository.remove('VRCX_snapshotRemoved');
        expect((await snapshot()).vrcx_snapshotremoved).toEqual({ removed: true, version: 2 });
    });

    it("sends a stored 'undefined' as it is, for the client to read as missing", async () => {
        await storeUnversioned('vrcx_snapshotundefined', 'undefined');
        expect((await snapshot()).vrcx_snapshotundefined).toEqual({ value: 'undefined', version: 0 });
    });

    it('leaves out a key longer than the snapshot allows, and still parses', async () => {
        await storePlain();
        const long = `vrcx_${'k'.repeat(MAX_SNAPSHOT_KEY_LENGTH)}`;
        await handle.configRepository.setString(long, 'kept on the server');
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const keys = await snapshot();
        expect(keys).not.toHaveProperty(long);
        expect(keys.vrcx_snapshotplain).toEqual({ value: 'second', version: 2 });
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(/longer than the snapshot allows/), expect.anything());
        warn.mockRestore();
    });

    // Every config read path must go through the one read function, so a rule added to it (a new secret, a new
    // override) applies to the snapshot without a case of its own here. Over rows of every kind: what a client
    // reads from the snapshot equals what the getter would answer it.
    it('gives, for every stored key, what the getter gives a client', async () => {
        await storePlain();
        for (const [index, key] of SERVER_ONLY_CONFIG_KEYS.entries()) {
            // oxlint-disable-next-line no-await-in-loop -- one row after another
            await handle.configRepository.setString(key, `server-only-${index}`);
        }
        await handle.configRepository.setString('savedCredentials', SAVED);
        await storeUnversioned('enableprimarypassword', 'true');
        await storeUnversioned('vrcx_snapshotundefined', 'undefined');
        await handle.configRepository.setString('VRCX_snapshotLarge', 'x'.repeat(MAX_INLINE_VALUE_BYTES + 1));
        await handle.configRepository.setString(`vrcx_${'k'.repeat(MAX_SNAPSHOT_KEY_LENGTH)}`, 'kept');
        await handle.configRepository.setString('VRCX_snapshotRemoved', 'here');
        await handle.configRepository.remove('VRCX_snapshotRemoved');
        vi.spyOn(log, 'warn').mockImplementation(() => {});
        const rows = await handle.sql.Execute("SELECT substr(key, 8) FROM configs WHERE substr(key, 1, 7) = 'config:'");
        expect(rows.length).toBeGreaterThan(SERVER_ONLY_CONFIG_KEYS.length);
        const keys = await snapshot();
        const OVER_RPC = 'read over RPC';
        const fromSnapshot: Record<string, unknown> = {};
        const fromGetter: Record<string, unknown> = {};
        for (const [rawKey] of rows) {
            const key = String(rawKey);
            const entry = keys[key.toLowerCase()] as { value?: string; removed?: true } | undefined;
            const long = key.length > MAX_SNAPSHOT_KEY_LENGTH;
            fromSnapshot[key] =
                long || (entry !== undefined && !entry.removed && entry.value === undefined)
                    ? OVER_RPC
                    : TYPED_READS.getString(entry?.value ?? null, null);
            // oxlint-disable-next-line no-await-in-loop -- one key after another
            const getter = await readConfigForClient(handle.configRepository, 'getString', key, null);
            const stored = typeof getter === 'string' ? getter : getter === null ? null : JSON.stringify(getter);
            fromGetter[key] =
                long || (stored !== null && Buffer.byteLength(stored) > MAX_INLINE_VALUE_BYTES) ? OVER_RPC : stored;
        }
        expect(fromSnapshot).toEqual(fromGetter);
    });

    it('answers config.snapshot over RPC, with no arguments only', async () => {
        await storePlain();
        const reply = await dispatchRpc(handle, { target: 'config', method: 'snapshot', args: [] });
        expect(reply.ok).toBe(true);
        expect(ConfigSnapshot.parse(reply.result).keys.vrcx_snapshotplain).toEqual({ value: 'second', version: 2 });
        expect(await dispatchRpc(handle, { target: 'config', method: 'snapshot' })).toMatchObject({ ok: true });
        for (const args of [['x'], {}, 'x']) {
            expect(await dispatchRpc(handle, { target: 'config', method: 'snapshot', args })).toEqual({
                ok: false,
                error: 'config.snapshot takes no arguments'
            });
        }
    });
});
