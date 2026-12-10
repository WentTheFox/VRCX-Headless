/**
 * Device ingest: the desktop sends its game log to the server over the
 * device channel, and the server writes the game-log rows, with the device's
 * session driving the server's game state: across server restarts, outages,
 * crashes and resends, every line has its row once.
 *
 * Log lines are
 * LogWatcher's output for a recorded fixture, moved to the last hour, since
 * an unseen device's lines older than a day are not processed.
 */
import { DatabaseSync } from 'node:sqlite';

import { expect } from 'vitest';

import { FAKE_VRCHAT_CONFIG_JSON, FAKE_VRCHAT_REGISTRY } from '../harness/headless-client/fake-preload.ts';
import {
    createScriptedDevice,
    currentUserBody,
    fixtureLines,
    waitFor,
    type DeviceLine,
    type FakeVRChat,
    type ScriptedDevice,
    type ServerUnderTest
} from '../harness/index.ts';
import { scenario } from './scenario.ts';
import { countRows, scenarioServer, settle } from './setup.ts';

const SESSION = 'output_log_2026-02-14_19-58-02';
const SHORT_SESSION = 'output_log_2026-02-21_14-30-11';

const world = scenarioServer();
const large = scenarioServer({ largeDatabase: true });

/** A device whose game is running: its lines are a live session's. */
const RUNNING = { state: { gameRunning: true, steamVRRunning: false } };

/** VRChat's offline window for close rule 1: the device unreachable this long while the account shows offline. */
const CLOSE_RULE_1_MS = 60_000;

function format(ms: number): string {
    return new Date(ms).toISOString();
}

/** The lines moved so the last is at `endAt`, keeping their spacing; in LogWatcher's format. */
function movedTo(lines: DeviceLine[], endAt = Date.now() - 60_000): DeviceLine[] {
    const last = Date.parse(lines.at(-1)[1]);
    return lines.map((line) => [line[0], format(Date.parse(line[1]) - last + endAt), ...line.slice(2)]);
}

/** The game-log table each line type is stored in. */
const TABLE_OF: Record<string, string> = {
    location: 'gamelog_location',
    'player-joined': 'gamelog_join_leave',
    'player-left': 'gamelog_join_leave',
    'portal-spawn': 'gamelog_portal_spawn',
    'video-play': 'gamelog_video_play',
    'resource-load-string': 'gamelog_resource_load',
    'resource-load-image': 'gamelog_resource_load',
    event: 'gamelog_event'
};

function gameLogTotals(server: ServerUnderTest): Record<string, number> {
    const tables = [...new Set(Object.values(TABLE_OF))];
    return Object.fromEntries(tables.map((table) => [table, countRows(server, `SELECT 1 FROM ${table}`)]));
}

/**
 * The rows `lines` add to each table, from a server with none of them stored, as upstream's handlers write them:
 *
 * - A play closes at a `location` or `location-destination` line, at `vrc-quit`, at a change of log file, and at the end
 *   when `closeAtEnd` (the game reported stopped, or a replay that ends with it not running); players still present
 *   then get a "left" row each;
 * - A `player-left` line has a row only for a player still present;
 * - A `video-play` line repeating the last video's URL since the last close writes nothing;
 * - Resource loads are stored only with `VRCX_logResourceLoad` on, which is off by default.
 */
function expectedRows(lines: DeviceLine[], { closeAtEnd = false } = {}): Record<string, number> {
    const counts: Record<string, number> = Object.fromEntries(Object.values(TABLE_OF).map((table) => [table, 0]));
    let present = new Set<string>();
    let lastVideo = '';
    let file: string | undefined;
    const close = () => {
        counts.gamelog_join_leave += present.size;
        present = new Set();
        lastVideo = '';
    };
    for (const line of lines) {
        if (file !== undefined && line[0] !== file) {
            close();
        }
        file = line[0];
        switch (line[2]) {
            case 'location':
                close();
                counts.gamelog_location++;
                break;
            case 'location-destination':
            case 'vrc-quit':
                close();
                break;
            case 'player-joined':
                present.add(line[4]);
                counts.gamelog_join_leave++;
                break;
            case 'player-left':
                if (present.delete(line[4])) {
                    counts.gamelog_join_leave++;
                }
                break;
            case 'portal-spawn':
                counts.gamelog_portal_spawn++;
                break;
            case 'video-play': {
                const url = decodeURI(line[3]);
                if (url !== lastVideo) {
                    lastVideo = url;
                    counts.gamelog_video_play++;
                }
                break;
            }
            case 'event':
                counts.gamelog_event++;
                break;
        }
    }
    if (closeAtEnd) {
        close();
    }
    return counts;
}

function added(after: Record<string, number>, before: Record<string, number>): Record<string, number> {
    return Object.fromEntries(Object.keys(after).map((table) => [table, after[table] - (before[table] ?? 0)]));
}

function leftRows(server: ServerUnderTest, displayName: string): any[] {
    const db = new DatabaseSync(server.scratch.databasePath, { readOnly: true });
    try {
        return db
            .prepare(`SELECT created_at FROM gamelog_join_leave WHERE type = 'OnPlayerLeft' AND display_name = ?`)
            .all(displayName);
    } finally {
        db.close();
    }
}

function queryRows(server: ServerUnderTest, sql: string, params: string[] = []): any[] {
    const db = new DatabaseSync(server.scratch.databasePath, { readOnly: true });
    try {
        return db.prepare(sql).all(...params);
    } finally {
        db.close();
    }
}

/** The players a play's lines leave in the instance at their end. */
function stillPresent(lines: DeviceLine[]): string[] {
    const present = new Map<string, string>();
    for (const line of lines) {
        if (line[2] === 'location') {
            present.clear();
        } else if (line[2] === 'player-joined') {
            present.set(line[4], line[3]);
        } else if (line[2] === 'player-left') {
            present.delete(line[4]);
        }
    }
    return [...present.values()];
}

/**
 * Has the fake show the account in `location`, as VRChat does while the game runs, until the returned function is
 * called. Without it a restarted server signs in to an account VRChat shows offline, and close rule 1 ends the restored
 * session of a device that has not said hello yet.
 */
function showInInstance(fake: FakeVRChat, location: string): () => void {
    const own = fake.route('GET /auth/user');
    const self = currentUserBody(fake.account, fake.friends);
    const split = location.indexOf(':');
    const presence = { ...self.presence, world: location.slice(0, split), instance: location.slice(split + 1) };
    fake.setRoute('GET /auth/user', { body: { ...self, presence } });
    return () => fake.setRoute('GET /auth/user', own);
}

/** The device's entry in `/api/health`. */
async function deviceHealth(client: { health: () => Promise<any> }, deviceId: string): Promise<any> {
    const health = await client.health();
    return health.devices.find((entry: { id: string }) => entry.id === deviceId);
}

async function startedDevice(server: ServerUnderTest, lines: DeviceLine[] = [], options = {}): Promise<ScriptedDevice> {
    const device = createScriptedDevice({ server, lines, ...options });
    await device.start();
    await device.flush();
    return device;
}

scenario('S7', 'The server is killed and restarted in the middle of a recorded game session', async () => {
    const server = await world.own();
    const lines = movedTo(fixtureLines(SESSION));
    const cut = lines.findIndex((line, i) => i > 10 && line[2] === 'player-left');
    const before = gameLogTotals(server);
    const device = await startedDevice(server, lines.slice(0, cut), RUNNING);

    const { fake } = await world.get();
    const shown = showInInstance(fake, lines.slice(0, cut).findLast((line) => line[2] === 'location')[3]);
    let restarted: ServerUnderTest;
    try {
        restarted = await world.restart(server);
        const again = device.restart();
        await again.start();
        again.queueLines(lines.slice(cut));
        await again.flush();
        await waitFor(
            () => added(gameLogTotals(restarted), before).gamelog_join_leave >= expectedRows(lines).gamelog_join_leave,
            30_000
        );
    } finally {
        shown();
    }
    await settle();
    expect(added(gameLogTotals(restarted), before)).toEqual(expectedRows(lines));
    // The player list was rebuilt: the players who left after the restart have their rows.
    for (const line of lines.slice(cut).filter((l) => l[2] === 'player-left')) {
        expect(leftRows(restarted, line[3])).toHaveLength(1);
    }
});

scenario('S8', 'The device reports game stop after a 30-second outage', async () => {
    const { server } = await world.get();
    const lines = movedTo(fixtureLines(SHORT_SESSION)).filter(
        (line) => line[2] !== 'vrc-quit' && line[2] !== 'player-left'
    );
    const device = await startedDevice(server, lines, RUNNING);
    const stoppedAt = Date.now() - 30_000;
    device.queueState({ gameRunning: false, at: new Date(stoppedAt).toISOString() });
    await device.flush();

    for (const name of lines.filter((line) => line[2] === 'player-joined').map((line) => line[3])) {
        await waitFor(() => leftRows(server, name).length > 0, 30_000);
        const [row] = leftRows(server, name);
        expect(Math.abs(Date.parse(row.created_at) - stoppedAt)).toBeLessThan(1_000);
    }
});

scenario('S9', 'A user-location frame arrives while a device session is open', async () => {
    // A server of its own: on the shared one another scenario's device can hold the game seat.
    const server = await world.own();
    const { fake } = await world.get();
    const client = await world.client(server);
    const lines = movedTo(fixtureLines(SHORT_SESSION)).filter((line) => line[2] !== 'vrc-quit');
    const location = lines.find((line) => line[2] === 'location')[3];
    // Clients see the game log only as the server's row messages, the desktop's own included.
    const stream = await client.sync();
    const device = await startedDevice(server, lines, RUNNING);
    // The device's initial event opened the session, in the instance its replay holds.
    expect(await deviceHealth(client, device.deviceId)).toMatchObject({
        session: 'running',
        seed: { rule: 'context' }
    });
    const rows = (at: string) => countRows(server, `SELECT 1 FROM gamelog_location WHERE location = '${at}'`);
    const elsewhere = 'wrld_00000000-0000-4000-8000-0000000000b9:20009';
    // The device's lines are stored: its world join, stamped with the line's time, and its players' rows.
    await waitFor(() => rows(location) === 1, 30_000);
    const stored = gameLogTotals(server);

    // The server's game is running, so the API path writes no world join of its own, for this instance or another.
    fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location, travelingToLocation: '' } });
    fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location: elsewhere } });
    await settle(2_000);
    expect(rows(location)).toBe(1);
    expect(rows(elsewhere)).toBe(0);
    expect(gameLogTotals(server)).toEqual(stored);
    expect(stored.gamelog_join_leave).toBe(expectedRows(lines).gamelog_join_leave);
    const [{ created_at: joinedAt }] = queryRows(server, `SELECT created_at FROM gamelog_location WHERE location = ?`, [
        location
    ]);
    expect(String(joinedAt).slice(0, 19)).toBe(lines.find((line) => line[2] === 'location')[1].slice(0, 19));
    // The client's stream carried the device's world join as a row, once.
    await stream.waitForMessage('row', (message) => message.set === 'gamelog.location');
    const announced = stream.messages
        .filter((message) => message.t === 'row' && message.set === 'gamelog.location')
        .flatMap((message) => message.rows);
    expect(announced.map((row) => row.location)).toEqual([location]);
    await stream.close();
});

scenario('S10', 'The device vanishes mid-session; later the fake shows the account offline', async () => {
    const server = await world.own();
    const { fake } = await world.get();
    const client = await world.client(server);
    const lines = movedTo(fixtureLines(SHORT_SESSION)).filter((line) => line[2] !== 'vrc-quit');
    const location = lines.find((line) => line[2] === 'location')[3];
    const device = await startedDevice(server, lines, RUNNING);
    const rows = (at: string) => countRows(server, `SELECT 1 FROM gamelog_location WHERE location = '${at}'`);
    // While the session is open, a user-location frame writes no row of its own: the one row is the device's line.
    fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location, travelingToLocation: '' } });
    await settle(2_000);
    expect(rows(location)).toBe(1);
    const stillThere = stillPresent(lines);
    expect(stillThere.length).toBeGreaterThan(0);

    // The device is gone; VRChat shows the account offline for longer than close rule 1 needs.
    fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location: 'offline' } });
    await settle(CLOSE_RULE_1_MS + 5_000);
    await waitFor(async () => (await deviceHealth(client, device.deviceId)).session === 'idle', 45_000);
    // The close ended the instance at the server's time: one "left" row for each player still there, recorded as the
    // server's own, so a later replay of the device's log can tell them apart.
    for (const name of stillThere) {
        expect(leftRows(server, name)).toHaveLength(1);
    }
    expect(countRows(server, `SELECT 1 FROM device_api_location WHERE kind = 'serverClose'`)).toBe(stillThere.length);
    // The game is no longer running on the server: the API path writes world joins again.
    const later = 'wrld_00000000-0000-4000-8000-0000000000b1:20001';
    fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location: later } });
    await waitFor(() => rows(later) === 1, 30_000);
});

scenario('S17', 'The device reports a crash-relaunch event', async () => {
    const { server } = await world.get();
    const device = await startedDevice(server, movedTo(fixtureLines(SHORT_SESSION)).slice(0, 3));
    const text = 'VRChat crashed and was relaunched by VRCX (fixture S17)';
    device.queueCrashRelaunch(['', format(Date.now()), 'event', text]);
    await device.flush();
    await waitFor(() => countRows(server, `SELECT 1 FROM gamelog_event WHERE data = '${text}'`) > 0, 30_000);
    await settle();
    expect(countRows(server, `SELECT 1 FROM gamelog_event WHERE data = '${text}'`)).toBe(1);
});

scenario('S18', 'The scripted device restarts with events still unacknowledged', async () => {
    const server = await world.own();
    const lines = movedTo(fixtureLines(SESSION));
    const before = gameLogTotals(server);
    const device = createScriptedDevice({ server, lines, batchSize: 5 });
    await device.start();
    await device.sendBatch();
    // The server stores this batch but the device never hears so.
    await device.sendBatch({ dropReply: true });
    const again = device.restart();
    await again.start();
    await again.flush();
    await settle(2_000);
    expect(added(gameLogTotals(server), before)).toEqual(expectedRows(lines));
});

scenario('S23', "A second device posts a past session while the first device's session is open", async () => {
    const server = await world.own();
    const live = movedTo(fixtureLines(SHORT_SESSION)).filter(
        (line) => line[2] !== 'vrc-quit' && line[2] !== 'player-left'
    );
    const past = movedTo(fixtureLines(SESSION), Date.now() - 3 * 60 * 60 * 1000);
    // The second PC is one the server knows, which has sent lines before: a device the server has never seen starts at
    // the newest stored row, past the session it holds.
    const second = createScriptedDevice({
        server,
        lines: past,
        deviceId: '00000000-0000-4000-8000-000000000002',
        name: 'Second PC'
    });
    await second.hello({ initial: false });
    const earlier = format(Date.parse(past[0][1]) - 60 * 60 * 1000);
    second.queueLines([[past[0][0], earlier, 'event', 'Earlier play on the second PC (fixture S23)']], {
        replay: true
    });
    await second.flush();
    const first = await startedDevice(server, live, RUNNING);
    const before = gameLogTotals(server);

    await second.start();
    const replies = await second.flush();
    expect(replies.at(-1)).toMatchObject({ wait: true });
    expect(gameLogTotals(server)).toEqual(before);

    // The first session goes on and ends. Its player list is the one it had: each leave line of a player still there
    // writes a row, and the close a "left" row for each of the rest, exactly as without the waiting device.
    const later = movedTo(fixtureLines(SHORT_SESSION)).filter(
        (line) => line[2] === 'player-left' || line[2] === 'vrc-quit'
    );
    first.queueLines(later);
    first.queueState({ gameRunning: false });
    await first.flush();
    const firstAdded = added(expectedRows([...live, ...later], { closeAtEnd: true }), expectedRows(live));
    expect(firstAdded.gamelog_join_leave).toBeGreaterThan(0);
    expect(added(gameLogTotals(server), before)).toEqual(firstAdded);

    // The second device's rows are stored once, in one more request.
    const handedOver = await second.flush();
    expect(handedOver.at(-1)).toMatchObject({ acked: second.lastN });
    const pastRows = expectedRows(past, { closeAtEnd: true });
    const both = Object.fromEntries(Object.entries(firstAdded).map(([table, n]) => [table, n + pastRows[table]]));
    expect(added(gameLogTotals(server), before)).toEqual(both);
});

scenario(
    'S24',
    'A device the server has not seen connects with two days of log, part of it already stored',
    async () => {
        const server = await world.own();
        const now = Date.now();
        const old = movedTo(fixtureLines(SESSION), now - 40 * 60 * 60 * 1000);
        const middle = movedTo(fixtureLines(SHORT_SESSION).slice(0, -1), now - 6 * 60 * 60 * 1000);
        const newest = movedTo(fixtureLines('output_log_2026-02-17_21-03-40'), now - 60_000);
        const twoDays = [...old, ...middle, ...newest];
        // Another device already stored the session of six hours ago.
        const empty = gameLogTotals(server);
        await startedDevice(server, middle, { deviceId: '00000000-0000-4000-8000-000000000001' });
        const before = gameLogTotals(server);
        expect(added(before, empty)).toEqual(expectedRows(middle, { closeAtEnd: true }));

        // Lines after max(now − 24 h, the newest stored row) are stored, once: the newest session, and nothing of the
        // two older ones.
        await startedDevice(server, twoDays, { deviceId: '00000000-0000-4000-8000-000000000004' });
        const expected = expectedRows(newest, { closeAtEnd: true });
        expect(expected.gamelog_location).toBeGreaterThan(0);
        await waitFor(
            () =>
                countRows(server, 'SELECT 1 FROM gamelog_location') >=
                before.gamelog_location + expected.gamelog_location,
            30_000
        );
        await settle(2_000);
        expect(added(gameLogTotals(server), before)).toEqual(expected);
    }
);

scenario(
    'S25',
    'A desktop with the VRChat registry is connected when an automatic settings backup is due',
    async () => {
        const { server } = await world.get();
        const client = await world.client(server);
        const DATE = 'VRCX_VRChatRegistryLastBackupDate';
        const BACKUPS = 'VRCX_VRChatRegistryBackups';
        // A read answers the value with its version.
        const read = async (key: string, fallback: string): Promise<string> => {
            const answer = await client.rpc('config', 'getString', [key, fallback]);
            return answer !== null && typeof answer === 'object' ? answer.value : answer;
        };
        const backups = async () => JSON.parse(await read(BACKUPS, '[]')) as any[];
        // Not due while the desktop starts, so its start-up check takes none.
        await client.rpc('config', 'setString', [DATE, new Date().toJSON()]);

        const desktop = await world.headless(server, 'desktop');
        await desktop.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
        await settle(1_000);
        const before = await backups();
        await client.rpc('config', 'setString', [DATE, new Date(0).toJSON()]);

        // The game has not run on this desktop: the hourly call takes no backup.
        expect(await desktop.callFunction('device.maybeAutoBackup')).toBe(false);
        await settle(1_000);
        expect(await backups()).toEqual(before);
        expect(await read(DATE, '')).toBe(new Date(0).toJSON());

        // Once the update loop has seen the game running, the hourly call takes one, with the registry and config.json.
        await desktop.callFunction('device.noteGameRunning', [true]);
        expect(await desktop.callFunction('device.maybeAutoBackup')).toBe(true);
        await waitFor(async () => (await backups()).length > before.length, 10_000);
        await settle(1_000);
        const after = await backups();
        expect(after).toHaveLength(before.length + 1);
        expect(after.at(-1)).toMatchObject({
            auto: true,
            data: FAKE_VRCHAT_REGISTRY,
            configJson: FAKE_VRCHAT_CONFIG_JSON
        });
        // The date moved once the backup was stored.
        expect(Date.parse(await read(DATE, ''))).toBeGreaterThan(0);
    }
);

scenario('S26', 'A desktop with a backlog for server A switches to server B, then back', async () => {
    const serverA = await world.own();
    const serverB = await world.own();
    const lines = movedTo(fixtureLines(SESSION));
    const beforeA = gameLogTotals(serverA);
    const beforeB = gameLogTotals(serverB);

    // A's events wait in A's outbox while the desktop is pointed at B.
    const onA = createScriptedDevice({ server: serverA, deviceId: '00000000-0000-4000-8000-000000000003' });
    await onA.start();
    onA.queueLines(lines);
    const remembered = onA.remember();
    expect(remembered.outbox.length).toBeGreaterThan(0);
    const onB = createScriptedDevice({ server: serverB, deviceId: '00000000-0000-4000-8000-000000000003' });
    await onB.start();
    await onB.flush();
    // B never sees A's backlog: nothing it was sent, nothing it processed.
    expect(
        onB.requests
            .flatMap((request) => (request.body as { events?: { kind: string }[] })?.events ?? [])
            .filter((event) => event.kind !== 'state')
    ).toEqual([]);

    const backOnA = createScriptedDevice({ server: serverA, remembered });
    await backOnA.start();
    const replies = await backOnA.flush();
    // A processed every waiting event and stored its rows; B stored none of them.
    expect(replies.at(-1)).toMatchObject({ acked: backOnA.lastN });
    expect(backOnA.lastN).toBeGreaterThanOrEqual(remembered.outbox.at(-1).n);
    await settle();
    expect(added(gameLogTotals(serverA), beforeA)).toEqual(expectedRows(lines));
    expect(gameLogTotals(serverB)).toEqual(beforeB);
});

scenario('S33', 'A device sends a video line with a malformed URL', async () => {
    // A server of its own: on the shared one another scenario's device can hold the game seat.
    const server = await world.own();
    const client = await world.client(server);
    const device = createScriptedDevice({ server });
    await device.start();
    const at = format(Date.now() - 1_000);
    // A file name no other line has, so the log check below finds ingest's own line, not any line logged that second.
    const file = 'output_log_fixture_s33_malformed.txt';
    const [malformed, after] = device.queueRawLines([
        [file, at, 'video-play', 'https://example.invalid/%E0%A4%A', 'Player 001'],
        [file, at, 'event', 'After the malformed line (fixture S33)']
    ]);
    const replies = await device.flush();
    // Both acknowledged: the line that threw is not retried, and ingest went on to the next.
    expect(replies.at(-1)).toMatchObject({ acked: device.lastN });
    expect(device.lastN).toBeGreaterThanOrEqual(after.n);
    // The line is logged with its file and time and counted in health, and the next line's row is stored.
    const logs = server.logs();
    expect(logs).toContain(`file: '${file}'`);
    expect(logs).toContain(`at: '${at}'`);
    expect(countRows(server, `SELECT 1 FROM gamelog_event WHERE data = 'After the malformed line (fixture S33)'`)).toBe(
        1
    );
    expect(countRows(server, `SELECT 1 FROM gamelog_video_play WHERE video_url LIKE 'https://example.invalid/%'`)).toBe(
        0
    );
    const health = await client.health();
    const mine = health.devices.find((entry: { id: string }) => entry.id === device.deviceId);
    expect(mine.deadLetters.threw?.count).toBe(1);
    expect(malformed.n).toBeLessThan(after.n);
});

scenario('S30', 'More than 500 game-log rows since the current location, then the server restarts', async () => {
    const server = await large.own();
    const start = Date.now() - 2 * 60 * 60 * 1000;
    const file = 'output_log_fixture_s30.txt';
    const location = 'wrld_00000000-0000-4000-8000-0000000000c1:30001~region(eu)';
    const lines: DeviceLine[] = [[file, format(start), 'location', location, 'Fixture World']];
    // Three players who join first and stay, then 600 joins and leaves of passers-by: the stayers' joins are more
    // than 500 rows back when the server rebuilds the player list.
    const stayers = [1, 2, 3].map((n) => [`Stayer ${n}`, `usr_00000000-0000-4000-b000-00000000000${n}`]);
    for (const [n, [name, id]] of stayers.entries()) {
        lines.push([file, format(start + 100 + n * 100), 'player-joined', name, id]);
    }
    for (let i = 0; i < 300; i++) {
        const name = `Passer ${i}`;
        const id = `usr_00000000-0000-4000-a000-${String(i).padStart(12, '0')}`;
        lines.push([file, format(start + 1_000 + i * 10_000), 'player-joined', name, id]);
        lines.push([file, format(start + 6_000 + i * 10_000), 'player-left', name, id]);
    }
    const device = await startedDevice(server, lines, RUNNING);

    const shown = showInInstance((await large.get()).fake, location);
    try {
        const restarted = await large.restart(server);
        const again = device.restart();
        await again.start();
        again.queueLines(stayers.map(([name, id]) => [file, format(Date.now() - 1_000), 'player-left', name, id]));
        await again.flush();
        for (const [name] of stayers) {
            await waitFor(() => leftRows(restarted, name).length === 1, 30_000);
        }
    } finally {
        shown();
    }
});

scenario('S31', 'A device the server has not seen connects for the first time with the game running', async () => {
    const server = await world.own();
    const lines = movedTo(fixtureLines(SHORT_SESSION)).filter((line) => line[2] !== 'vrc-quit');
    // Local mode already stored the first part of this play.
    await server.stop();
    const local = new DatabaseSync(server.scratch.databasePath);
    try {
        const location = lines.find((line) => line[2] === 'location');
        local
            .prepare(
                `INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) VALUES (?, ?, ?, ?, 0, '')`
            )
            .run(location[1], location[3], location[3].split(':')[0], location[4]);
    } finally {
        local.close();
    }
    const restarted = await world.restart(server);
    const before = countRows(restarted, `SELECT 1 FROM gamelog_join_leave WHERE type = 'OnPlayerLeft'`);
    await startedDevice(restarted, lines, { state: { gameRunning: true, steamVRRunning: false } });
    await settle(2_000);
    expect(countRows(restarted, `SELECT 1 FROM gamelog_join_leave WHERE type = 'OnPlayerLeft'`)).toBe(
        before + lines.filter((line) => line[2] === 'player-left').length
    );
    expect(countRows(restarted, `SELECT 1 FROM gamelog_location WHERE time < 0`)).toBe(0);
    expect(countRows(restarted, `SELECT 1 FROM gamelog_join_leave WHERE time < 0`)).toBe(0);
});

scenario(
    'S32',
    'The network drops long enough for close rule 1, then returns with the game still running',
    async () => {
        const server = await world.own();
        const { fake } = await world.get();
        const client = await world.client(server);
        const lines = movedTo(fixtureLines(SHORT_SESSION)).filter(
            (line) => line[2] !== 'vrc-quit' && line[2] !== 'player-left'
        );
        const device = await startedDevice(server, lines, { state: { gameRunning: true, steamVRRunning: false } });

        fake.pushFrame({ type: 'user-location', content: { userId: fake.account.id, location: 'offline' } });
        await settle(CLOSE_RULE_1_MS + 5_000);
        await waitFor(async () => (await deviceHealth(client, device.deviceId)).session === 'idle', 45_000);
        const apiRowsBefore = countRows(server, `SELECT 1 FROM gamelog_location`);

        // The device returns: a new hello and its initial state reopen the session, and live lines are the session's.
        const again = device.restart();
        await again.start();
        const left = movedTo(fixtureLines(SHORT_SESSION)).filter((line) => line[2] === 'player-left');
        again.queueLines(left.map((line) => line.with(1, format(Date.now()))));
        const replies = await again.flush();
        expect(replies.at(-1)).toMatchObject({ acked: again.lastN });
        expect(await deviceHealth(client, again.deviceId)).toMatchObject({ session: 'running', holdsSeat: true });
        // The close ended each player's stay once; their leave lines after it, in the reopened session, add none.
        for (const line of left) {
            expect(leftRows(server, line[3])).toHaveLength(1);
        }

        // The reopened session is the server's game: VRChat reporting the account in an instance writes no world join
        // of the API path's own, though a closed session would.
        const location = lines.find((line) => line[2] === 'location')[3];
        fake.pushFrame({
            type: 'user-location',
            content: { userId: fake.account.id, location, travelingToLocation: '' }
        });
        // A player joining and leaving now is stored. The close ended the instance, so until the next location line
        // the session has none, as upstream's has none after a game start.
        const file = lines.at(-1)[0];
        const newcomer = ['Fixture S32 Newcomer', 'usr_00000000-0000-4000-d000-000000000032'];
        again.queueLines([
            [file, format(Date.now()), 'player-joined', ...newcomer],
            [file, format(Date.now() + 1_000), 'player-left', ...newcomer]
        ]);
        await again.flush();
        await waitFor(() => leftRows(server, newcomer[0]).length === 1, 30_000);
        await settle(2_000);
        expect(countRows(server, `SELECT 1 FROM gamelog_location`)).toBe(apiRowsBefore);
        expect(
            queryRows(server, `SELECT type FROM gamelog_join_leave WHERE display_name = ? ORDER BY id`, [
                newcomer[0]
            ]).map((row) => row.type)
        ).toEqual(['OnPlayerJoined', 'OnPlayerLeft']);
    }
);
