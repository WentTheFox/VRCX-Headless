/**
 * The longest single event-loop block of each heavy database operation, run
 * alone against a copy of the large database, in the server's own process
 * setup: upstream's `database` facade over `window.SQLite`, the gateway to
 * the writer worker.
 *
 * This is the figure the database worker is accepted on: under 50 ms per
 * operation (docs/specs/single-owner-sync/09-tests.md, "Measures"). It is a
 * measurement, not a test: nothing here fails on a slow figure, and the
 * results are compared by hand.
 *
 *     node --import ./server/register-hooks.mts server/test/benchmarks/event-loop-blocks.bench.ts \
 *         [--db=<large database>] [--out=<results.json>]
 *
 * The database is `--db`, else `VRCX_LARGE_DATABASE` (the benchmark job's
 * cached file), else one generated first. It is copied, so the original is
 * never written.
 */
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

import { generateLargeDatabase, LARGE_DATABASE_SEED, userPrefixOf } from '../harness/large-db.ts';
import { DEFAULT_ACCOUNT } from '../harness/fake-vrchat.ts';
import { makeScratchDir } from '../harness/launcher.ts';
import { environment, type BenchmarkResult } from './environment.ts';

/** The thresholds this benchmark is read against, for the report only. */
const BLOCK_THRESHOLD_MS = 50;

/** The largest sizes a client may ask for (`server/src/http/rpc-db-policy.ts`, upstream's settings limits). */
const TABLE_MAX_SIZE_MAX = 10_000;
const SEARCH_LIMIT_MAX = 100_000;

const FRIENDS_RECONCILED = 2_000;
const BURST_STATEMENTS = 2_000;

const { values } = parseArgs({ options: { db: { type: 'string' }, out: { type: 'string' } } });

const scratch = makeScratchDir('vrcx-bench-blocks-');
const databasePath = path.join(scratch.dataDir, 'VRCX.sqlite3');
const source = values.db ?? process.env.VRCX_LARGE_DATABASE;
if (source) {
    copyFileSync(source, databasePath);
} else {
    console.log('Generating the large database...');
    await generateLargeDatabase({ seed: LARGE_DATABASE_SEED, path: databasePath });
}
// Nothing the server reads may come from the real data directory.
process.env.VRCX_DATABASE = databasePath;
process.env.VRCX_DATA_DIR = scratch.dataDir;
process.env.VRCX_LOG_LEVEL ??= 'warn';

const { openDatabase } = await import('../../src/db/database.ts');
const { backfill: backfillSeenAvatars } = await import('../../src/seen-avatars.ts');
const { backfillEntityCache } = await import('../../src/entity-cache-backfill.ts');

const handle = await openDatabase({ databasePath, connection: 'worker' });
const gateway = handle.sql as import('../../src/db/gateway.ts').Gateway;
await handle.configRepository.init();
const { database, dbVars } = handle;
// Set directly rather than through `initUserTables`, which would start both backfills in the background; each is
// measured on its own below. The generator's `migrate` already made the tables.
dbVars.userId = DEFAULT_ACCOUNT.id;
dbVars.userPrefix = userPrefixOf(DEFAULT_ACCOUNT.id);
const prefix = dbVars.userPrefix;

const histogram = monitorEventLoopDelay({ resolution: 1 });
histogram.enable();

const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves once nothing is held by the gateway or with the worker, and that has lasted a turn. Upstream's facade
 * reaches `window.SQLite` a few promise steps after each call, so the gateway is read only after a real yield.
 */
async function settled() {
    for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        const { queueDepth, inFlight } = gateway.stats();
        if (queueDepth === 0 && inFlight === 0) {
            return;
        }
        await gateway.idle();
    }
}

type Operation = { name: string; detail: string; run: () => Promise<unknown> };

const operations: Operation[] = [
    {
        name: 'friend-log-reconciliation',
        detail: `a first reconciliation of ${FRIENDS_RECONCILED} friends: setFriendLogCurrentArray, then one setFriendLogCurrent and addFriendLogHistory per friend, issued without awaiting as upstream does`,
        async run() {
            const rows = Array.from({ length: FRIENDS_RECONCILED }, (_, i) => ({
                userId: `usr_${String(i).padStart(8, '0')}-0000-4000-8000-00000000bench`,
                displayName: `Reconciled ${i}`,
                trustLevel: 'Known User',
                friendNumber: 0
            }));
            database.setFriendLogCurrentArray(rows);
            const at = new Date().toISOString();
            for (const [i, row] of rows.entries()) {
                database.setFriendLogCurrent({ ...row, friendNumber: i + 1 });
                database.addFriendLogHistory({
                    created_at: at,
                    type: 'Friend',
                    userId: row.userId,
                    displayName: row.displayName,
                    previousDisplayName: '',
                    trustLevel: row.trustLevel,
                    previousTrustLevel: '',
                    friendNumber: i + 1
                });
            }
            await settled();
        }
    },
    {
        name: 'lookupFeedDatabase',
        detail: `every feed type, ${TABLE_MAX_SIZE_MAX} rows`,
        run: () => database.lookupFeedDatabase([], [], TABLE_MAX_SIZE_MAX)
    },
    {
        name: 'lookupGameLogDatabase',
        detail: `every game-log type, ${TABLE_MAX_SIZE_MAX} rows`,
        run: () => database.lookupGameLogDatabase([], [], TABLE_MAX_SIZE_MAX)
    },
    {
        name: 'searchFeedDatabase',
        detail: `a search every friend matches ("Friend"), every feed type, ${SEARCH_LIMIT_MAX} rows`,
        run: () => database.searchFeedDatabase('Friend', [], [], SEARCH_LIMIT_MAX)
    },
    {
        name: 'getFriendLogHistory',
        detail: 'the whole friend log',
        run: () => database.getFriendLogHistory()
    },
    {
        name: 'table-page',
        // Which read "one table page read" means is still open; this is the reading taken until the owner answers.
        detail: "the row counts of every table, as the settings page's table sizes read them (provisional reading of 'one table page read')",
        async run() {
            const sizes = Object.keys(database).filter((key) => /^get\w+TableSize$/.test(key));
            return Promise.all(sizes.map((key) => database[key]()));
        }
    },
    {
        name: 'seen-avatars-backfill',
        detail: 'the seen_avatars backfill over the whole avatar feed',
        run: () => backfillSeenAvatars(prefix)
    },
    {
        name: 'entity-cache-backfill',
        detail: 'the entity_cache backfill over every source table',
        run: () => backfillEntityCache(prefix)
    },
    {
        name: 'burst',
        detail: `${BURST_STATEMENTS} inserts issued in one turn through window.SQLite, without awaiting each (S13's load)`,
        async run() {
            const sqlite = (globalThis as any).SQLite;
            await sqlite.ExecuteNonQuery('CREATE TABLE IF NOT EXISTS bench_burst (n INTEGER, at TEXT)');
            const pending = [];
            for (let n = 0; n < BURST_STATEMENTS; n++) {
                pending.push(
                    sqlite.ExecuteNonQuery('INSERT INTO bench_burst (n, at) VALUES (@n, @at)', {
                        '@n': n,
                        '@at': new Date().toISOString()
                    })
                );
            }
            await Promise.all(pending);
        }
    }
];

const results: BenchmarkResult['results'] = [];
try {
    // Let opening the database settle before the first measurement.
    await idle(500);
    for (const operation of operations) {
        await idle(200);
        histogram.reset();
        // The first sample after a reset only restarts the monitor's clock, so a block before the monitor's next tick
        // would go unrecorded: let it tick first.
        await idle(20);
        const started = performance.now();
        await operation.run();
        const durationMs = performance.now() - started;
        // One more turn, so a block at the very end is recorded.
        await idle(20);
        const longestBlockMs = histogram.max / 1e6;
        results.push({
            operation: operation.name,
            detail: operation.detail,
            longestBlockMs: Number(longestBlockMs.toFixed(1)),
            durationMs: Number(durationMs.toFixed(1))
        });
        const flag = longestBlockMs < BLOCK_THRESHOLD_MS ? '' : `  (over ${BLOCK_THRESHOLD_MS} ms)`;
        console.log(
            `${operation.name.padEnd(28)} longest block ${longestBlockMs.toFixed(1).padStart(8)} ms   total ${durationMs.toFixed(0).padStart(6)} ms${flag}`
        );
    }
} finally {
    histogram.disable();
    await handle.close();
    scratch.remove();
}

const report: BenchmarkResult = {
    benchmark: 'event-loop-blocks',
    stage: 'worker',
    thresholds: { longestBlockMs: BLOCK_THRESHOLD_MS },
    ...environment(),
    results
};
if (values.out) {
    writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`Results written to ${values.out}`);
}
