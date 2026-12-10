/**
 * What a full instance costs VRChat: the real server, a desktop in a live
 * session and forty players the server has never seen joining one after
 * another. Upstream's join handler fetches each unknown player's user and
 * public profile without waiting, and its world change looks up every
 * player in the list it has not cached; the server's lookup budget and its
 * cache of users VRChat reported missing keep that to at most one request per
 * player and kind, within the per-minute budget, as the fake's request log
 * shows.
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_LOOKUPS_PER_MINUTE } from '../../src/ingest/lookup-budget.ts';
import { createScriptedDevice, waitFor, type DeviceLine } from '../harness/index.ts';
import { countRows, scenarioServer, settle } from '../scenarios/setup.ts';

const world = scenarioServer();

const PLAYERS = 40;
const FILE = 'output_log_fixture_full_instance.txt';
const LOCATION = 'wrld_00000000-0000-4000-8000-0000000000f1:40001~region(eu)';

function format(ms: number): string {
    return new Date(ms).toISOString().slice(0, 19);
}

const playerId = (n: number) => `usr_00000000-0000-4000-c000-${String(n).padStart(12, '0')}`;

describe('lookups in a full instance', () => {
    it('asks VRChat about each unknown player at most once per kind, within the budget', async () => {
        const server = await world.own();
        const { fake } = await world.get();
        const start = Date.now() - 2 * 60 * 1000;
        const lines: DeviceLine[] = [[FILE, format(start), 'location', LOCATION, 'Fixture World']];
        for (let n = 1; n <= PLAYERS; n++) {
            lines.push([FILE, format(start + n * 1_000), 'player-joined', `Fixture Player ${n}`, playerId(n)]);
        }
        // A second world change with everyone still listed: upstream looks up the list's uncached players again.
        lines.push([FILE, format(start + (PLAYERS + 5) * 1_000), 'location', LOCATION, 'Fixture World']);
        const before = fake.requests.length;

        const device = createScriptedDevice({ server, state: { gameRunning: true, steamVRRunning: false } });
        await device.start();
        device.queueLines(lines);
        const replies = await device.flush();
        expect(replies.at(-1)).toMatchObject({ acked: device.lastN });
        await waitFor(
            () => countRows(server, `SELECT 1 FROM gamelog_join_leave WHERE type = 'OnPlayerJoined'`) >= PLAYERS,
            30_000
        );
        await settle(2_000);

        const perPlayer = new Map<string, number>();
        for (const request of fake.requests.slice(before)) {
            const match = /\/(users|profile)\/(usr_00000000-0000-4000-c000-\d{12})$/.exec(request.path);
            if (match !== null) {
                const key = `${match[1]} ${match[2]}`;
                perPlayer.set(key, (perPlayer.get(key) ?? 0) + 1);
            }
        }
        const repeated = [...perPlayer].filter(([, count]) => count > 1);
        expect(repeated).toEqual([]);
        const total = [...perPlayer.values()].reduce((sum, count) => sum + count, 0);
        expect(total).toBeGreaterThan(0);
        expect(total).toBeLessThanOrEqual(DEFAULT_LOOKUPS_PER_MINUTE);
    });
});
