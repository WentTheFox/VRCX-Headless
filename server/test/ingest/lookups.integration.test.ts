/**
 * What a full instance costs VRChat: the real server, a desktop in a live
 * session and forty players the server has never seen joining one after
 * another. Upstream's join handler fetches each unknown player's user and
 * public profile without waiting, and its world change looks up every
 * player in the list it has not cached. The fake's request log shows the
 * per-minute budget holding, at most one request per player and kind with
 * the budget out of the way, and none at all for replayed lines.
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_LOOKUPS_PER_MINUTE } from '../../src/ingest/lookup-budget.ts';
import { createScriptedDevice, waitFor, type DeviceLine } from '../harness/index.ts';
import type { ServerUnderTest } from '../harness/launcher.ts';
import { countRows, scenarioServer, settle } from '../scenarios/setup.ts';

const world = scenarioServer();

const PLAYERS = 40;
const FILE = 'output_log_fixture_full_instance.txt';
const LOCATION = 'wrld_00000000-0000-4000-8000-0000000000f1:40001~region(eu)';
/** A budget no full instance reaches, so only the cache can keep a lookup from repeating. */
const UNBOUNDED = { env: { VRCX_INGEST_LOOKUPS_PER_MINUTE: '1000' } };

function format(ms: number): string {
    return new Date(ms).toISOString();
}

const playerId = (n: number) => `usr_00000000-0000-4000-c000-${String(n).padStart(12, '0')}`;

/** Forty players joining one after another, then a second world change with all of them still listed. */
function fullInstance(start: number, first = 1): DeviceLine[] {
    const lines: DeviceLine[] = [[FILE, format(start), 'location', LOCATION, 'Fixture World']];
    for (let i = 1; i <= PLAYERS; i++) {
        const n = first + i - 1;
        lines.push([FILE, format(start + i * 1_000), 'player-joined', `Fixture Player ${n}`, playerId(n)]);
    }
    lines.push([FILE, format(start + (PLAYERS + 5) * 1_000), 'location', LOCATION, 'Fixture World']);
    return lines;
}

/**
 * Sends the lines from a new desktop with its game running, waits for every join to be stored, then for the requests
 * the lines started to reach the fake, and counts them by kind and player.
 */
async function lookupsFor(server: ServerUnderTest, lines: DeviceLine[], options: { replay?: boolean } = {}) {
    const { fake } = await world.get();
    const before = fake.requests.length;
    const joined = () => countRows(server, `SELECT 1 FROM gamelog_join_leave WHERE type = 'OnPlayerJoined'`);
    const device = createScriptedDevice({ server, state: { gameRunning: true, steamVRRunning: false } });
    await device.start();
    device.queueLines(lines, options);
    const replies = await device.flush();
    expect(replies.at(-1)).toMatchObject({ acked: device.lastN });
    await waitFor(() => joined() >= PLAYERS, 30_000);
    // The handler starts its requests without waiting for them; a stray one reaches the fake within milliseconds.
    await settle(2_000);
    const perPlayer = new Map<string, number>();
    for (const request of fake.requests.slice(before)) {
        const match = /\/(users|profile)\/(usr_00000000-0000-4000-c000-\d{12})$/.exec(request.path);
        if (match !== null) {
            const key = `${match[1]} ${match[2]}`;
            perPlayer.set(key, (perPlayer.get(key) ?? 0) + 1);
        }
    }
    return perPlayer;
}

describe('lookups in a full instance', () => {
    // Every line is processed within one minute of the server's clock, so the budget is what bounds the requests.
    it('keeps the lookups a live full instance causes within the per-minute budget', async () => {
        const server = await world.own();
        const perPlayer = await lookupsFor(server, fullInstance(Date.now() - 2 * 60 * 1000));
        const total = [...perPlayer.values()].reduce((sum, count) => sum + count, 0);
        expect(total).toBeGreaterThan(0);
        expect(total).toBeLessThanOrEqual(DEFAULT_LOOKUPS_PER_MINUTE);
    });

    // With the budget out of the way, every player is asked about, and the second world change's look-up of the
    // list finds them cached. Passing proves no request repeats for a reason other than the budget.
    it('asks VRChat about each unknown player at most once per kind, the second world change included', async () => {
        const server = await world.own(UNBOUNDED);
        const perPlayer = await lookupsFor(server, fullInstance(Date.now() - 2 * 60 * 1000));
        expect([...perPlayer].filter(([, count]) => count > 1)).toEqual([]);
        expect([...perPlayer.keys()].filter((key) => key.startsWith('users '))).toHaveLength(PLAYERS);
    });

    // A replay can hold a day of joins, which the desktop looked up when it saw them. Passing proves upstream's own
    // join handler, run for replayed lines, reaches VRChat for none of them, though the budget would allow it.
    it('asks VRChat about no player a replayed line names', async () => {
        const server = await world.own(UNBOUNDED);
        const perPlayer = await lookupsFor(server, fullInstance(Date.now() - 10 * 60 * 1000, 101), { replay: true });
        expect([...perPlayer.keys()]).toEqual([]);
    });
});
