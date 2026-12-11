/**
 * `server/src/config-repair.ts`: config values a misreading client stored as
 * "[object Object]" are removed when `serve` starts.
 *
 * A web bundle older than its server took each config read's `{value, version}`
 * reply as the value and wrote it back with setString, so the database kept
 * "[object Object]": the language showed as that in Settings on every client,
 * and a JSON setting stored so stops the app at start. Refusing such writes
 * keeps new ones out; this clears the ones already stored.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { removeObjectStrings } from '../src/config-repair.ts';
import { log } from '../src/log.ts';

describe('removeObjectStrings', () => {
    let dir: string;
    let handle: any;
    const stored = async (key: string) =>
        (await handle.sql.Execute('SELECT value FROM configs WHERE key = @key', { '@key': `config:${key}` }))[0]?.[0] ??
        null;

    beforeAll(async () => {
        const { openDatabase } = await import('../src/db/database.ts');
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-config-repair-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
    });

    afterAll(async () => {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    // Passing proves each corrupt key is removed through the versioned repository (so clients holding the old value
    // are told), the removal is logged by key, and every other value, a string that only contains the text included,
    // is left alone. A second run finds nothing.
    it('removes the keys stored as "[object Object]", raises their versions and leaves the rest', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const raw = (key: string, value: string) =>
            handle.sql.ExecuteNonQuery('INSERT OR REPLACE INTO configs (key, value) VALUES (@key, @value)', {
                '@key': `config:${key}`,
                '@value': value
            });
        await raw('vrcx_applanguage', '[object Object]');
        await raw('vrcx_tablepagesizes', '[object Object]');
        await raw('vrcx_thememode', 'dark');
        await raw('vrcx_autostatechangealonedesc', 'my [object Object] status');
        // Free text, and a key the settings table does not know: the text may be what someone saved.
        await raw('vrcx_autostatechangecompanydesc', '[object Object]');
        await raw('vrcx_notatablekey', '[object Object]');

        expect(await removeObjectStrings(handle)).toEqual(['vrcx_applanguage', 'vrcx_tablepagesizes']);
        expect(await stored('vrcx_autostatechangecompanydesc')).toBe('[object Object]');
        expect(await stored('vrcx_notatablekey')).toBe('[object Object]');
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('may be real text were kept'), {
            keys: ['vrcx_autostatechangecompanydesc', 'vrcx_notatablekey']
        });

        expect(await stored('vrcx_applanguage')).toBeNull();
        expect(await stored('vrcx_tablepagesizes')).toBeNull();
        expect(await stored('vrcx_thememode')).toBe('dark');
        expect(await stored('vrcx_autostatechangealonedesc')).toBe('my [object Object] status');
        expect(await handle.configVersions.getVersion('vrcx_applanguage')).toBe(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('[object Object]'), {
            keys: ['vrcx_applanguage', 'vrcx_tablepagesizes']
        });

        warn.mockClear();
        expect(await removeObjectStrings(handle)).toEqual([]);
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('read as their defaults'), expect.anything());
        warn.mockRestore();
    });
});
