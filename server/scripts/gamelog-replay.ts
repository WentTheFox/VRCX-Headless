/**
 * Replays recorded VRChat log lines through the server's copy of upstream's game-log code, against a scratch copy of
 * a desktop's database, and compares the game-log rows it writes with the rows the desktop wrote for the same lines.
 * It answers whether the server can process a desktop's game log itself and write what the desktop would have.
 *
 * node --import ./server/register-hooks.mts server/scripts/gamelog-replay.ts\
 * --db=<copy of VRCX.sqlite3> --lines=<LogDump output> --user=<usr_ id> --out=<scratch dir>
 *
 * `--lines` is what `tests/dotnet/LogDump` writes: one `[fileName, dt, type, ...args]` array per line. The database
 * is copied twice into `--out` (`reference.sqlite3`, untouched, and `replay.sqlite3`, whose game-log rows inside the
 * replayed span are deleted and written again by the replay). `--out` receives `report.json`, every difference, and
 * `summary.md`, counts only. The copies hold the VRChat session: delete `--out` afterwards.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
    diffTable,
    GAMELOG_TABLES,
    locationKey,
    summarise,
    summaryMarkdown,
    type Difference,
    type Row
} from './gamelog-replay-diff.ts';

const REPOSITORY = path.resolve(import.meta.dirname, '../..');

/** Types the device never sends to the server; `vrc-quit` only ends a session here. */
const DEVICE_ONLY = new Set([
    'screenshot',
    'api-request',
    'sticker-spawn',
    'vrc-quit',
    'udon-exception',
    'video-sync',
    'avatar-change',
    'photon-id'
]);

/** A desktop notices the game has exited a few seconds after VRChat's quit line; allow for a slow exit. */
const CLOSE_WINDOW_MS = 5 * 60 * 1000;

type LogLine = [string, string, string, ...string[]];

function parseFlags(argv: string[]): Record<string, string> {
    const flags: Record<string, string> = {};
    for (const arg of argv) {
        const match = /^--([^=]+)=(.*)$/.exec(arg);
        if (!match) throw new Error(`Unexpected argument: ${arg}`);
        flags[match[1]] = match[2];
    }
    for (const name of ['db', 'lines', 'user', 'out']) {
        if (!flags[name]) throw new Error(`--${name} is required`);
    }
    return flags;
}

function realOrResolved(file: string): string {
    return existsSync(file) ? realpathSync(file) : path.resolve(file);
}

function isInside(child: string, parent: string): boolean {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Copies a database with its write-ahead log, so rows not yet checkpointed come along. */
function copyDatabase(from: string, to: string) {
    copyFileSync(from, to);
    for (const suffix of ['-wal', '-shm']) {
        if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
    }
}

function readRows(databasePath: string, table: string, from: string, to: string) {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
        const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
        if (!exists) return [];
        return db
            .prepare(`SELECT * FROM ${table} WHERE created_at >= ? AND created_at <= ? ORDER BY created_at, id`)
            .all(from, to) as Row[];
    } finally {
        db.close();
    }
}

/** Nothing the replay does may reach VRChat or anywhere else: only the fake on loopback answers. */
function refuseOffLoopbackFetch() {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname !== '127.0.0.1') {
            return Promise.reject(new Error(`The replay refuses a request off this machine: ${url.origin}`));
        }
        return realFetch(input, init);
    };
}

async function main() {
    const flags = parseFlags(process.argv.slice(2));
    const source = realOrResolved(flags.db);
    const out = realOrResolved(flags.out);
    const user = flags.user;

    const { resolveDatabasePath } = await import('../src/paths.ts');
    if (source === realOrResolved(resolveDatabasePath().databasePath)) {
        throw new Error('--db is the live database. Copy it first, and pass the copy.');
    }
    if (isInside(out, REPOSITORY)) {
        throw new Error(
            '--out is inside the repository. The database copies hold a VRChat session: use a scratch directory.'
        );
    }
    if (!/^usr_[0-9a-f-]+$/.test(user)) throw new Error('--user must be a usr_ id');

    const lines = readFileSync(flags.lines, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as LogLine);
    if (lines.length === 0) throw new Error('--lines holds no lines');

    // The span the replay rewrites: from the first line to a close window after the last, since a desktop writes its
    // last "left" rows when it notices the game has gone.
    const times = lines.map((line) => line[1]).toSorted((a, b) => a.localeCompare(b));
    const spanFrom = times[0];
    const spanTo = new Date(Date.parse(times[times.length - 1]) + CLOSE_WINDOW_MS).toISOString();

    mkdirSync(out, { recursive: true });
    const referencePath = path.join(out, 'reference.sqlite3');
    const replayPath = path.join(out, 'replay.sqlite3');
    copyDatabase(source, referencePath);
    copyDatabase(source, replayPath);

    const scratch = new DatabaseSync(replayPath);
    for (const table of Object.keys(GAMELOG_TABLES)) {
        const exists = scratch.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
        if (exists) {
            scratch.prepare(`DELETE FROM ${table} WHERE created_at >= ? AND created_at <= ?`).run(spanFrom, spanTo);
        }
    }
    scratch.close();

    const { startFakeVRChat } = await import('../test/harness/fake-vrchat.ts');
    const fake = await startFakeVRChat();
    refuseOffLoopbackFetch();
    process.env.VRCX_DATABASE = replayPath;

    const { migrate, openDatabase } = await import('../src/db.ts');
    const { flushPacedSQLite } = await import('../src/shims/sqlite.ts');
    const { buildUserAgent, readVersion } = await import('../src/globals.ts');
    const { installWebApi } = await import('../src/webapi-init.ts');
    const { mountHeadlessApp } = await import('../src/app.ts');
    const handle = await openDatabase({ databasePath: replayPath, create: false });
    await migrate(handle, { userId: user });
    installWebApi(handle, { userAgent: buildUserAgent(readVersion()) });
    const { AppDebug } = await import('../../vrcx/src/services/appConfig.js');
    AppDebug.endpointDomain = fake.apiBase;
    AppDebug.websocketDomain = fake.wsBase;

    const { stores } = await mountHeadlessApp();
    const { addGameLogEntry } = await import('../../vrcx/src/coordinators/gameLogCoordinator.js');
    const { runUpdateIsGameRunningFlow } = await import('../../vrcx/src/coordinators/gameCoordinator.js');
    const { runLastLocationResetFlow } = await import('../../vrcx/src/coordinators/locationCoordinator.js');
    const { useLocationStore } = await import('../../vrcx/src/stores/location.js');
    const { default: gameLogService } = await import('../../vrcx/src/services/gameLog.js');
    const locationStore = useLocationStore();
    // So the account's own join is skipped, as upstream does for the signed-in user.
    stores.user.currentUser.id = user;

    const closeTimes = new Set<string>();
    const locationLines = new Set<string>();
    const closedLocations = new Set<string>();
    const thrown: { dt: string; type: string; error: string }[] = [];
    let running = false;
    // The location argument follows upstream's two callers: the live path passes the store's last location, the
    // start-up replay the last location line it has read. The server's ingest will keep the same rule.
    let replayLocation = '';

    const close = async (dt: string) => {
        // The session ends at this line's time, as the server will close a past session: the players still present
        // leave now, and the location row gets its time. The stop flow then finds nobody left to write.
        const { location, date } = locationStore.lastLocation;
        if (location && date > 0) closedLocations.add(locationKey(new Date(date).toJSON(), location));
        await runLastLocationResetFlow(dt);
        await runUpdateIsGameRunningFlow(false, false);
        closeTimes.add(dt);
        running = false;
    };

    for (let i = 0; i < lines.length; i++) {
        const [fileName, dt, type, ...args] = lines[i];
        const isLastOfFile = i === lines.length - 1 || lines[i + 1][0] !== fileName;
        if (!running && type !== 'vrc-quit' && (i === 0 || lines[i - 1][0] !== fileName)) {
            // oxlint-disable-next-line no-await-in-loop -- lines must be processed one at a time, in log order
            await runUpdateIsGameRunningFlow(true, false);
            running = true;
        }

        if (!DEVICE_ONLY.has(type)) {
            const gameLog = gameLogService.parseRawGameLog(dt, type, args);
            if (type === 'location') {
                replayLocation = gameLog.location;
                locationLines.add(locationKey(dt, gameLog.location));
            }
            const location = running ? locationStore.lastLocation.location : replayLocation;
            try {
                // oxlint-disable-next-line no-await-in-loop -- each line depends on the state the one before left
                await addGameLogEntry(gameLog, location);
            } catch (err) {
                thrown.push({ dt, type, error: err instanceof Error ? err.message : String(err) });
            }
        }

        if (running && (type === 'vrc-quit' || isLastOfFile)) {
            // oxlint-disable-next-line no-await-in-loop -- a close must land before the next line is processed
            await close(dt);
        }
    }

    // Some of upstream's writes are not awaited (a location row's time, a group name); let them land.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await flushPacedSQLite();
    handle.close();
    await fake.close();

    const facts = { closeTimes, locationLines, closedLocations, closeWindowMs: CLOSE_WINDOW_MS };
    const differences: Difference[] = [];
    for (const table of Object.keys(GAMELOG_TABLES)) {
        differences.push(
            ...diffTable(
                table,
                readRows(referencePath, table, spanFrom, spanTo),
                readRows(replayPath, table, spanFrom, spanTo),
                facts
            )
        );
    }

    const summary = summarise(differences);
    const files = new Set(lines.map((line) => line[0])).size;
    const header =
        `Replayed ${lines.length} lines from ${files} log files, ${spanFrom} to ${times[times.length - 1]}; ` +
        `${closeTimes.size} sessions closed, ${thrown.length} lines threw.\n\n`;
    writeFileSync(
        path.join(out, 'report.json'),
        JSON.stringify(
            { spanFrom, spanTo, lines: lines.length, files, closeTimes: [...closeTimes], thrown, summary, differences },
            null,
            2
        )
    );
    writeFileSync(path.join(out, 'summary.md'), header + summaryMarkdown(summary, differences));
    console.log(header + summaryMarkdown(summary, differences));
    console.log(
        `Wrote ${path.join(out, 'report.json')} and summary.md. Delete ${out} when done: it holds the session.`
    );
}

main().then(
    () => process.exit(0),
    (err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
    }
);
