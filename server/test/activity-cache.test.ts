/**
 * `server/src/activity-cache.ts`: the Activity cache is cleared once when the
 * fork's session rules change, so saved heatmaps are not kept on old numbers.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    ACTIVITY_SESSION_RULES,
    ACTIVITY_SESSION_RULES_KEY,
    clearActivityCache,
    resetActivityCacheIfRulesChanged
} from '../src/activity-cache.ts';
import { log } from '../src/log.ts';
import { SQLiteShim } from '../src/db/connection.ts';
import type { SQLiteContract } from '../src/db/database.ts';
import { Gateway } from '../src/db/gateway.ts';
import { startWriterWorker } from '../src/db/writer-client.ts';

let sql: SQLiteContract;
let closeSql: () => Promise<void> | void;
let dir: string | null = null;
let config: Map<string, string>;
const configRepository = {
    getString: async (key, defaultValue = null) => config.get(key) ?? defaultValue,
    setString: async (key, value) => void config.set(key, String(value))
};

const count = async (table) => (await sql.Execute(`SELECT COUNT(*) FROM ${table}`))[0][0];

async function openSql(connection: 'direct' | 'worker') {
    if (connection === 'direct') {
        const shim = new SQLiteShim().open(':memory:');
        sql = shim;
        closeSql = () => shim.close();
        return;
    }
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-activity-cache-'));
    const writer = await startWriterWorker(path.join(dir, 'VRCX.sqlite3'), {
        fence: new Int32Array(new SharedArrayBuffer(4))
    });
    const gateway = new Gateway(writer, { monitor: false });
    sql = gateway;
    closeSql = () => gateway.close();
}

describe.each(['direct', 'worker'] as const)('with a %s connection', (connection) => {
    beforeEach(async () => {
        vi.spyOn(log, 'info').mockImplementation(() => {});
        config = new Map();
        await openSql(connection);
        for (const table of [
            'usr1_activity_sessions_v2',
            'usr1_activity_sync_state_v2',
            'usr1_activity_bucket_cache_v2',
            'gamelog_location'
        ]) {
            await sql.ExecuteNonQuery(`CREATE TABLE ${table} (v INTEGER)`);
            await sql.ExecuteNonQuery(`INSERT INTO ${table} (v) VALUES (1), (2)`);
        }
    });

    afterEach(async () => {
        await closeSql();
        if (dir !== null) {
            rmSync(dir, { recursive: true, force: true });
            dir = null;
        }
        vi.restoreAllMocks();
    });

    describe('clearActivityCache', () => {
        it('empties the activity cache tables and nothing else', async () => {
            expect(await clearActivityCache(sql)).toHaveLength(3);
            expect(await count('usr1_activity_sessions_v2')).toBe(0);
            expect(await count('usr1_activity_sync_state_v2')).toBe(0);
            expect(await count('usr1_activity_bucket_cache_v2')).toBe(0);
            expect(await count('gamelog_location')).toBe(2);
        });
    });

    describe('resetActivityCacheIfRulesChanged', () => {
        it('clears the cache once when the rules changed, and records them', async () => {
            config.set(ACTIVITY_SESSION_RULES_KEY, 'older');
            expect(await resetActivityCacheIfRulesChanged({ sql, configRepository })).toBe(true);
            expect(await count('usr1_activity_bucket_cache_v2')).toBe(0);
            expect(config.get(ACTIVITY_SESSION_RULES_KEY)).toBe(ACTIVITY_SESSION_RULES);

            await sql.ExecuteNonQuery('INSERT INTO usr1_activity_bucket_cache_v2 (v) VALUES (3)');
            expect(await resetActivityCacheIfRulesChanged({ sql, configRepository })).toBe(false);
            expect(await count('usr1_activity_bucket_cache_v2')).toBe(1);
        });

        it('clears a database that never recorded any rules', async () => {
            expect(await resetActivityCacheIfRulesChanged({ sql, configRepository })).toBe(true);
            expect(await count('usr1_activity_sessions_v2')).toBe(0);
        });
    });
});
