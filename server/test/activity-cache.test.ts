/**
 * `server/src/activity-cache.ts`: the Activity cache is cleared once when the
 * fork's session rules change, so saved heatmaps are not kept on old numbers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    ACTIVITY_SESSION_RULES,
    ACTIVITY_SESSION_RULES_KEY,
    clearActivityCache,
    resetActivityCacheIfRulesChanged
} from '../src/activity-cache.ts';
import { log } from '../src/log.ts';
import { SQLiteShim } from '../src/db/connection.ts';

let sqlite: SQLiteShim;
let config: Map<string, string>;
const configRepository = {
    getString: async (key, defaultValue = null) => config.get(key) ?? defaultValue,
    setString: async (key, value) => void config.set(key, String(value))
};

const count = (table) => sqlite.Execute(`SELECT COUNT(*) FROM ${table}`)[0][0];

beforeEach(() => {
    vi.spyOn(log, 'info').mockImplementation(() => {});
    config = new Map();
    sqlite = new SQLiteShim().open(':memory:');
    for (const table of [
        'usr1_activity_sessions_v2',
        'usr1_activity_sync_state_v2',
        'usr1_activity_bucket_cache_v2',
        'gamelog_location'
    ]) {
        sqlite.ExecuteNonQuery(`CREATE TABLE ${table} (v INTEGER)`);
        sqlite.ExecuteNonQuery(`INSERT INTO ${table} (v) VALUES (1), (2)`);
    }
});

afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
});

describe('clearActivityCache', () => {
    it('empties the activity cache tables and nothing else', () => {
        expect(clearActivityCache(sqlite)).toHaveLength(3);
        expect(count('usr1_activity_sessions_v2')).toBe(0);
        expect(count('usr1_activity_sync_state_v2')).toBe(0);
        expect(count('usr1_activity_bucket_cache_v2')).toBe(0);
        expect(count('gamelog_location')).toBe(2);
    });
});

describe('resetActivityCacheIfRulesChanged', () => {
    it('clears the cache once when the rules changed, and records them', async () => {
        config.set(ACTIVITY_SESSION_RULES_KEY, 'older');
        expect(await resetActivityCacheIfRulesChanged({ sqlite, configRepository })).toBe(true);
        expect(count('usr1_activity_bucket_cache_v2')).toBe(0);
        expect(config.get(ACTIVITY_SESSION_RULES_KEY)).toBe(ACTIVITY_SESSION_RULES);

        sqlite.ExecuteNonQuery('INSERT INTO usr1_activity_bucket_cache_v2 (v) VALUES (3)');
        expect(await resetActivityCacheIfRulesChanged({ sqlite, configRepository })).toBe(false);
        expect(count('usr1_activity_bucket_cache_v2')).toBe(1);
    });

    it('clears a database that never recorded any rules', async () => {
        expect(await resetActivityCacheIfRulesChanged({ sqlite, configRepository })).toBe(true);
        expect(count('usr1_activity_sessions_v2')).toBe(0);
    });
});
