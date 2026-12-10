/**
 * The server is the only committer of the rows a friend's change causes,
 * whatever clients do around it. Two servers, each on its own fake VRChat and
 * database, are sent the same friends' changes as pipeline frames. One has no
 * client. The other has a headless client signed in throughout and a scripted
 * one that fetches the changed friend from VRChat through the server, before
 * or after the frame, and drops and reopens its sync channel at random
 * points. Both must commit the same rows.
 *
 * The interleavings come from a seeded generator, so a failure names the seed
 * and the steps that reproduce it. A friend's own changes stay in order, as
 * VRChat sends them: a fetch made before a frame finishes before that frame,
 * and the next change waits for both. Different friends' steps interleave.
 *
 * `VRCX_PROPERTY_RUNS` (default 2) and `VRCX_PROPERTY_SEED` set how many
 * interleavings run and where the seeds start; raise the runs locally for a
 * longer search. Not run on a schedule in CI.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { startHeadlessClient, type HeadlessClient } from '../../harness/headless-client/index.ts';
import {
    connect,
    fakeFriend,
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    waitFor,
    type FakeFriend,
    type FakeVRChat,
    type ScriptedClient,
    type ServerUnderTest,
    type SyncStream,
    type Template
} from '../../harness/index.ts';
import { queryDatabase, settle, syncWhenReady, userTable, waitForSignedIn } from '../setup.ts';

const WORLD = 'wrld_00000000-0000-4000-8000-0000000000c1';
const FRIEND_COUNT = 3;
const CHANGES_PER_FRIEND = 4;
/** One friend's changes in a run never repeat a status pair: it has no more changes than there are statuses. */
const STATUSES = ['active', 'join me', 'ask me', 'busy'];
/** How long the server takes a status change with the same status and previous status for a repeat. */
const SAME_STATUS_WINDOW_MS = 11_000;

const RUNS = Math.max(1, Number(process.env.VRCX_PROPERTY_RUNS) || 2);
const FIRST_SEED = Number(process.env.VRCX_PROPERTY_SEED) || 0x5eed;

/** The rows compared: what each table says happened, without ids or times. */
const TABLES: Record<string, string> = {
    feed_gps: 'user_id, location, previous_location',
    feed_status: 'user_id, status, status_description, previous_status, previous_status_description'
};

function friends(): FakeFriend[] {
    return Array.from({ length: FRIEND_COUNT }, (_, i) =>
        fakeFriend(i + 1, { location: `${WORLD}:${i + 1}`, status: 'active' })
    );
}

/** Mulberry32: small, seeded and the same on every platform. */
function generator(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

type Change = { friend: number; kind: 'location' | 'status'; fetch: 'none' | 'before' | 'after' };
type Step = Change | { reconnect: true };

/**
 * One interleaving: each friend's changes in order, friends' changes merged
 * at random, and sync-channel reconnects between them.
 */
function interleaving(seed: number): { steps: Step[]; gaps: number[] } {
    const random = generator(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)];
    const queues: Change[][] = Array.from({ length: FRIEND_COUNT }, (_, friend) =>
        Array.from({ length: CHANGES_PER_FRIEND }, () => ({
            friend,
            kind: pick(['location', 'status'] as const),
            fetch: pick(['none', 'before', 'after'] as const)
        }))
    );
    const steps: Step[] = [];
    while (queues.some((queue) => queue.length > 0)) {
        if (random() < 0.15) {
            steps.push({ reconnect: true });
        }
        steps.push(pick(queues.filter((queue) => queue.length > 0)).shift());
    }
    // Short gaps, so a frame often lands while the server still handles the step before it.
    return { steps, gaps: steps.map(() => Math.floor(random() * 250)) };
}

type World = {
    fake: FakeVRChat;
    template: Template;
    server: ServerUnderTest;
    /** The highest row id of each compared table when the current run started. */
    marks: Record<string, number>;
};

async function startWorld(): Promise<World> {
    const fake = await startFakeVRChat({
        friends: friends(),
        routes: { [`GET /worlds/${WORLD}`]: { body: { id: WORLD, name: 'Property World', authorId: '', tags: [] } } }
    });
    const template = await prepareTemplateDatabase(fake);
    const server = await startServer({ template });
    return { fake, template, server, marks: {} };
}

async function stopWorld(world: World | undefined) {
    if (!world) {
        return;
    }
    await world.server.stop().catch(() => {});
    world.server.scratch.remove();
    world.template.scratch.remove();
    await world.fake.close();
}

/** Waits until the server has its friends list and its pipeline, so a frame is not lost before either. */
async function untilListening(world: World) {
    await waitFor(
        () =>
            world.fake.requests.some((r) => r.method === 'UPGRADE') &&
            world.fake.requests.some((r) => r.method === 'GET' && r.path.endsWith('/auth/user/friends')),
        120_000
    );
}

function markWorld(world: World) {
    for (const table of Object.keys(TABLES)) {
        const [row] = queryDatabase(
            world.server,
            `SELECT COALESCE(MAX(id), 0) AS id FROM ${userTable(world.fake, table)}`
        );
        world.marks[table] = Number(row.id);
    }
}

/** Each compared table's rows since the run started, in order for each friend. */
function committed(world: World): Record<string, Record<string, string[]>> {
    const result: Record<string, Record<string, string[]>> = {};
    for (const [table, columns] of Object.entries(TABLES)) {
        const rows = queryDatabase(
            world.server,
            `SELECT ${columns} FROM ${userTable(world.fake, table)} WHERE id > @mark ORDER BY id`,
            { mark: world.marks[table] }
        );
        const byFriend: Record<string, string[]> = {};
        for (const row of rows) {
            (byFriend[row.user_id] ??= []).push(JSON.stringify(row));
        }
        result[table] = byFriend;
    }
    return result;
}

/** The fake's state after the change, and the frame VRChat sends for it. */
function applyChange(fake: FakeVRChat, change: Change, serial: number): { type: string; content: unknown } {
    const friend = fake.friends[change.friend];
    if (change.kind === 'location') {
        const location = `${WORLD}:${serial}`;
        fake.updateFriend(friend.id, { location });
        return {
            type: 'friend-location',
            content: { userId: friend.id, location, worldId: WORLD, travelingToLocation: '', user: { ...friend } }
        };
    }
    const status = STATUSES[(STATUSES.indexOf(friend.status) + 1) % STATUSES.length];
    fake.updateFriend(friend.id, { status, statusDescription: `property ${serial}` });
    return { type: 'friend-update', content: { userId: friend.id, user: { ...friend } } };
}

describe('single committer', () => {
    let reference: World;
    let gated: World;
    let headless: HeadlessClient;
    let fetcher: ScriptedClient;
    let stream: SyncStream | null = null;
    let lastRunEnded = 0;

    beforeAll(async () => {
        // One at a time: two servers booting together compete for the machine.
        reference = await startWorld();
        gated = await startWorld();
        fetcher = await connect(gated.server);
        await waitForSignedIn(fetcher);
        stream = await syncWhenReady(fetcher);
        headless = await startHeadlessClient(gated.server);
        await headless.waitForState('watchState.isLoggedIn', (value) => value === true, 120_000);
        await Promise.all([untilListening(reference), untilListening(gated)]);
        // Sign-in's own writes settle before the first run's marks.
        await settle(5_000);
    });

    afterAll(async () => {
        await headless?.stop().catch(() => {});
        await stream?.close().catch(() => {});
        await fetcher?.close().catch(() => {});
        await stopWorld(gated);
        await stopWorld(reference);
    });

    /** A client opening the friend's profile: the server applies what VRChat answers. */
    const fetchFriend = async (index: number) => {
        const url = `${gated.fake.apiBase}/users/${gated.fake.friends[index].id}`;
        const reply = await fetcher.rpc('webapi', 'Execute', [{ url, method: 'GET' }]);
        if (reply.Item1 !== 200) {
            throw new Error(`GET ${url} answered ${reply.Item1}`);
        }
    };

    for (let run = 0; run < RUNS; run++) {
        const seed = FIRST_SEED + run;
        test(`commits the same rows with clients as without, seed ${seed}`, async () => {
            const { steps, gaps } = interleaving(seed);
            // The server collapses a status change repeating one from the last 10 s, so runs start apart.
            await settle(Math.max(0, lastRunEnded + SAME_STATUS_WINDOW_MS - Date.now()));
            markWorld(reference);
            markWorld(gated);
            let serial = seed * 100;

            for (const [i, step] of steps.entries()) {
                if ('reconnect' in step) {
                    const after = stream?.messages.reduce((last, m) => Math.max(last, m.seq ?? 0), 0) ?? 0;
                    const epoch = stream?.hello.epoch;
                    await stream?.close();
                    stream = await syncWhenReady(fetcher, { epoch, after });
                } else {
                    serial += 1;
                    const frames = [reference, gated].map((world) => applyChange(world.fake, step, serial));
                    if (step.fetch === 'before') {
                        await fetchFriend(step.friend);
                    }
                    reference.fake.pushFrame(frames[0]);
                    gated.fake.pushFrame(frames[1]);
                    if (step.fetch === 'after') {
                        await fetchFriend(step.friend);
                    }
                }
                await settle(gaps[i]);
            }

            const expected = await (async () => {
                await settle(3_000);
                return committed(reference);
            })();
            const context = `seed ${seed}, steps ${JSON.stringify(steps)}`;
            // Every change wrote a row without clients: the reference itself is not missing any.
            const changes = steps.filter((step): step is Change => !('reconnect' in step));
            const count = (rows: Record<string, string[]>) =>
                Object.values(rows).reduce((sum, list) => sum + list.length, 0);
            expect(count(expected.feed_gps), context).toBe(changes.filter((c) => c.kind === 'location').length);
            expect(count(expected.feed_status), context).toBe(changes.filter((c) => c.kind === 'status').length);

            await waitFor(() => JSON.stringify(committed(gated)) === JSON.stringify(expected), 30_000).catch(() => {});
            // Late duplicates would land after the rows matched.
            await settle(2_000);
            lastRunEnded = Date.now();
            expect(committed(gated), context).toEqual(expected);
        });
    }
});
