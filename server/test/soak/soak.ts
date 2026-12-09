/**
 * The soak: the real `serve` against the fake VRChat for an hour, restarted
 * every few minutes, with two headless clients (a browser and a desktop
 * whose game is not running) following it. Friends change state at a steady
 * rate and the browser writes a friend-log row every few seconds through its
 * link, so restarts land on writes in flight. At the end it checks:
 *
 * - No duplicate row: per table, rows equal in every column but the id;
 * - No client stuck: within 30 s of the last restart each client's link is `connected` and has seen the hub's last `seq`;
 * - The server's memory: RSS after the first restart and after the last, growing by less than 20 MB.
 *
 * It writes a JSON report and exits non-zero on a failure. A script, not a
 * Vitest file, so `test:server` never runs it.
 *
 *     pnpm run soak -- [--minutes=60] [--restart-every=5] [--out=soak-report.json]
 */
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { startHeadlessClient, type HeadlessClient } from '../harness/headless-client/index.ts';
import {
    connect,
    fakeFriend,
    prepareTemplateDatabase,
    restartServer,
    startFakeVRChat,
    startServer,
    userPrefixOf,
    waitFor,
    type FakeVRChat,
    type ServerUnderTest
} from '../harness/index.ts';

const { values } = parseArgs({
    // `pnpm run soak -- …` passes the `--` on.
    args: process.argv.slice(2).filter((arg) => arg !== '--'),
    options: {
        minutes: { type: 'string', default: '60' },
        'restart-every': { type: 'string', default: '5' },
        out: { type: 'string', default: 'soak-report.json' }
    }
});
const minutes = Number(values.minutes);
const restartEveryMinutes = Number(values['restart-every']);
if (!(minutes > 0) || !(restartEveryMinutes > 0) || restartEveryMinutes > minutes) {
    throw new Error('--minutes and --restart-every must be positive, and --restart-every no more than --minutes');
}

const FRIEND_CHANGE_EVERY_MS = 2_000;
const WRITE_EVERY_MS = 5_000;
const CAUGHT_UP_WITHIN_MS = 30_000;
const MAX_RSS_GROWTH_BYTES = 20 * 1024 * 1024;
const FRIENDS = Array.from({ length: 8 }, (_, i) => fakeFriend(i + 1));
const WORLD = 'wrld_00000000-0000-4000-8000-0000000000f1';
/** The account's tables, and the shared game-log ones, that a duplicate write would show in. */
const ACCOUNT_TABLES = [
    'feed_gps',
    'feed_status',
    'feed_online_offline',
    'feed_avatar',
    'feed_bio',
    'friend_log_history',
    'notifications'
];
const SHARED_TABLES = ['gamelog_location', 'gamelog_join_leave', 'gamelog_event', 'gamelog_external'];

type Check = { name: string; ok: boolean; detail: unknown };

const idle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server's `/api/health`, through a scripted client closed afterwards. */
async function serverHealth(server: ServerUnderTest) {
    const client = await connect(server);
    try {
        return await client.health();
    } finally {
        await client.close().catch(() => {});
    }
}

/** One friend change: alternately a move to another instance and a status change. */
function changeAFriend(fake: FakeVRChat, n: number) {
    const friend = FRIENDS[n % FRIENDS.length];
    if (n % 2 === 0) {
        const location = `${WORLD}:${1000 + n}`;
        const user = fake.updateFriend(friend.id, { location });
        fake.pushFrame({
            type: 'friend-location',
            content: { userId: friend.id, location, worldId: WORLD, travelingToLocation: '', user }
        });
    } else {
        const user = fake.updateFriend(friend.id, { statusDescription: `soak ${n}` });
        fake.pushFrame({ type: 'friend-update', content: { userId: friend.id, user } });
    }
}

/**
 * Rows equal in every column but the id, per table: each group of them, with
 * how many there are, and the rows each table holds, so a check that read
 * nothing shows.
 */
function duplicateRows(databasePath: string, accountId: string) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const prefix = userPrefixOf(accountId);
        const tables = [...ACCOUNT_TABLES.map((name) => `${prefix}_${name}`), ...SHARED_TABLES];
        const found: Record<string, unknown[]> = {};
        const rows: Record<string, number> = {};
        for (const table of tables) {
            const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[])
                .map((column) => column.name)
                .filter((name) => name !== 'id');
            if (columns.length === 0) {
                continue;
            }
            rows[table] = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
            const list = columns.map((name) => `"${name}"`).join(', ');
            const groups = db
                .prepare(`SELECT ${list}, COUNT(*) AS copies FROM ${table} GROUP BY ${list} HAVING COUNT(*) > 1`)
                .all();
            if (groups.length > 0) {
                found[table] = groups;
            }
        }
        return { found, rows };
    } finally {
        db.close();
    }
}

async function main() {
    const report: { options: unknown; restarts: number; writes: unknown; checks: Check[]; error?: string } = {
        options: { minutes, restartEveryMinutes },
        restarts: 0,
        writes: { sent: 0, failed: 0 },
        checks: []
    };
    const fake = await startFakeVRChat({ friends: FRIENDS });
    const template = await prepareTemplateDatabase(fake);
    let server: ServerUnderTest = await startServer({ template });
    const clients: { name: string; client: HeadlessClient }[] = [];
    /** Set at the end: the traffic loops below stop. */
    const traffic = { stopped: false };
    try {
        for (const kind of ['web', 'desktop'] as const) {
            const client = await startHeadlessClient(server, { kind });
            await client.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
            clients.push({ name: kind, client });
        }
        const [{ client: browser }] = clients;

        // Steady traffic until the end: friend changes from VRChat, and writes from the browser.
        let changes = 0;
        const friendTraffic = (async () => {
            while (!traffic.stopped) {
                changeAFriend(fake, changes++);
                await idle(FRIEND_CHANGE_EVERY_MS);
            }
        })();
        const writes = { sent: 0, failed: 0 };
        report.writes = writes;
        const writeTraffic = (async () => {
            while (!traffic.stopped) {
                const friend = FRIENDS[writes.sent % FRIENDS.length];
                const row = {
                    created_at: new Date().toJSON(),
                    type: 'Unfriend',
                    userId: friend.id,
                    displayName: `soak write ${writes.sent}`
                };
                writes.sent += 1;
                // A write the link could not confirm may fail; it must still never land twice.
                await browser.callFunction('database.addFriendLogHistoryArray', [[row]]).catch(() => {
                    writes.failed += 1;
                });
                await idle(WRITE_EVERY_MS);
            }
        })();

        const rss: number[] = [];
        const restarts = Math.floor(minutes / restartEveryMinutes);
        for (let i = 0; i < restarts; i++) {
            await idle(restartEveryMinutes * 60_000);
            server = await restartServer(server);
            report.restarts += 1;
            let health: any = null;
            await waitFor(async () => {
                health = await serverHealth(server).catch(() => null);
                return health !== null;
            }, 60_000);
            if (i === 0 || i === restarts - 1) {
                rss.push(health.memory.rss);
            }
            console.log(`Restart ${i + 1} of ${restarts} done`);
        }
        const lastRestartAt = Date.now();
        traffic.stopped = true;
        await Promise.all([friendTraffic, writeTraffic]);

        // No client stuck.
        const caughtUp: Record<string, unknown> = {};
        let allCaughtUp = true;
        for (const { name, client } of clients) {
            const wanted = (await serverHealth(server)).sync.replay.lastSeq;
            const remaining = Math.max(0, lastRestartAt + CAUGHT_UP_WITHIN_MS - Date.now());
            const ok = await waitFor(
                async () =>
                    (await client.getState('sync.link.state')) === 'connected' &&
                    (await client.getState('sync.link.lastSeq')) >= wanted,
                Math.max(remaining, 1)
            ).then(
                () => true,
                () => false
            );
            caughtUp[name] = {
                ok,
                state: await client.getState('sync.link.state'),
                lastSeq: await client.getState('sync.link.lastSeq'),
                hubLastSeq: wanted
            };
            allCaughtUp &&= ok;
        }
        report.checks.push({ name: 'no client stuck', ok: allCaughtUp, detail: caughtUp });

        const growth = rss.length === 2 ? rss[1] - rss[0] : 0;
        report.checks.push({
            name: 'server memory',
            ok: growth < MAX_RSS_GROWTH_BYTES,
            detail: { rssAfterFirstRestart: rss[0], rssAfterLastRestart: rss.at(-1), growth }
        });

        // Stopped before the database is read, so nothing is mid-write.
        await Promise.all(clients.map(({ client }) => client.stop().catch(() => {})));
        clients.length = 0;
        await server.stop();
        const { found, rows } = duplicateRows(server.scratch.databasePath, fake.account.id);
        // The browser's writes all reach the friend log, so a check that found no rows there read the wrong tables.
        const readSomething = Object.entries(rows).some(([table, n]) => table.endsWith('_friend_log_history') && n > 0);
        report.checks.push({
            name: 'no duplicate row',
            ok: readSomething && Object.keys(found).length === 0,
            detail: { duplicates: found, rows }
        });
    } catch (err) {
        report.error = err instanceof Error ? (err.stack ?? err.message) : String(err);
    } finally {
        traffic.stopped = true;
        await Promise.all(clients.map(({ client }) => client.stop().catch(() => {})));
        await server.stop().catch(() => {});
        server.scratch.remove();
        template.scratch.remove();
        await fake.close();
    }
    writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    const failed = report.error !== undefined || report.checks.some((check) => !check.ok);
    for (const check of report.checks) {
        console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name}`);
    }
    if (report.error) {
        console.error(report.error);
    }
    console.log(`Report: ${values.out}`);
    process.exitCode = failed ? 1 : 0;
}

await main();
