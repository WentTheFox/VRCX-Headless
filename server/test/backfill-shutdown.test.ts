/**
 * A login's background backfills cut short by shutdown log at debug, as the
 * other work shutdown refuses does; any other failure still warns.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ShutdownError } from '../src/db/gateway.ts';
import { installEntityCacheBackfill } from '../src/entity-cache-backfill.ts';
import { log } from '../src/log.ts';
import { installSeenAvatars } from '../src/seen-avatars.ts';

const savedSQLite = globalThis.SQLite;

/** `window.SQLite` that runs table creation and refuses everything else with `refusal`. */
function refusingSQLite(refusal: () => Error) {
    const run = async (sql: string) => {
        if (/^\s*CREATE\b/i.test(sql)) {
            return 0;
        }
        throw refusal();
    };
    return { Execute: run, ExecuteJson: run, ExecuteNonQuery: run, ExecuteInsert: run };
}

afterEach(() => {
    globalThis.SQLite = savedSQLite;
    vi.restoreAllMocks();
});

describe.each([
    ['entity_cache', installEntityCacheBackfill],
    ['seen_avatars', installSeenAvatars]
] as const)('the %s backfill', (table, install) => {
    const login = async (refusal: () => Error) => {
        globalThis.SQLite = refusingSQLite(refusal);
        const database = { initUserTables: async () => null, addAvatarToDatabase: async () => null } as Record<
            string,
            Function
        >;
        install(database, { userPrefix: 'usr_backfill_test' });
        await database.initUserTables('usr_backfill_test');
    };

    it('logs a refusal during shutdown at debug, not as a warning', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const debug = vi.spyOn(log, 'debug').mockImplementation(() => {});
        await login(() => new ShutdownError());
        await vi.waitFor(() =>
            expect(debug).toHaveBeenCalledWith(expect.stringContaining(`${table} backfill stopped by shutdown`))
        );
        expect(warn).not.toHaveBeenCalled();
    });

    it('still warns about any other failure', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        await login(() => new Error('disk I/O error'));
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(`${table} backfill failed: disk I/O error`));
    });
});
