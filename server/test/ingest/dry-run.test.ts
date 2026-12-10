/**
 * The dry run: device lines are processed but store no game-log row; the rows
 * they would have stored are compared with the desktop's, and a difference is
 * logged with its line. Any other write a line causes is refused and logged.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DryRunComparator, setDryRunComparator } from '../../src/ingest/dry-run.ts';
import { log } from '../../src/log.ts';
import { runAsRpcClient } from '../../src/rpc-caller.ts';
import { stateEvent } from '../device/fixtures.ts';
import { fakeGameLog, fakeLocationStore, FILE, ingestWorld, line, lineIn, replayed } from './fixtures.ts';

let world: Awaited<ReturnType<typeof ingestWorld>> | null = null;
let comparator: DryRunComparator;
let warn: ReturnType<typeof vi.spyOn>;

const T = '2026-12-10T10:00:00.000Z';
const T1 = '2026-12-10T10:00:01.000Z';
const T2 = '2026-12-10T10:00:02.000Z';
const T3 = '2026-12-10T10:00:03.000Z';

beforeEach(() => {
    comparator = new DryRunComparator();
    setDryRunComparator(comparator);
    warn = vi.spyOn(log, 'warn');
});

afterEach(async () => {
    await world?.close();
    world = null;
    setDryRunComparator(null);
    vi.restoreAllMocks();
});

const state = (gameRunning: boolean, at: string) => {
    const { n: _n, ...event } = stateEvent(0, gameRunning, at);
    return event;
};

/** The desktop, with the game running: the same flow, its own stores, its rows written over RPC. */
function liveDesktop() {
    const locationStore = fakeLocationStore();
    locationStore.setLastLocation({ date: 0, location: '', name: '', playerList: new Map(), friendList: new Map() });
    const flow = fakeGameLog(world.handle, locationStore, [], { running: true });
    return {
        locationStore,
        /** The desktop's game-running flow when the game stops, at its own clock. */
        stop: (at: string) => runAsRpcClient('desktop-1', () => flow.runLastLocationResetFlow(at)),
        async run(...lines: ReturnType<typeof line>[]) {
            for (const { item } of lines) {
                const [, dt, type, ...args] = item;
                // oxlint-disable-next-line eslint/no-await-in-loop -- in log order, as the desktop runs them
                await runAsRpcClient('desktop-1', () =>
                    flow.addGameLogEntry(flow.parseRawGameLog(dt, type, args), locationStore.lastLocation.location)
                );
            }
        }
    };
}

/** The desktop's game-running flow on a stop: it ends the instance at its own clock. */
async function desktopStops() {
    await runAsRpcClient('desktop-1', async () => {
        await world.handle.database.addGamelogJoinLeaveBulk([
            {
                created_at: '2026-12-10T10:00:05.123Z',
                type: 'OnPlayerLeft',
                displayName: 'Player 1',
                location: 'wrld_a:1',
                userId: 'usr_1',
                time: 4123
            }
        ]);
        world.handle.database.updateGamelogLocationTimeToDatabase({ time: 5123, created_at: T });
    });
}

const differences = () => warn.mock.calls.filter(([message]) => message === 'ingest dry-run difference');
const refusals = () => warn.mock.calls.filter(([message]) => message === 'ingest dry-run refused a write');

/** The desktop's own write of the row the line `event` stores, as it arrives over RPC. */
function desktopWrites(data: string, at = T) {
    return runAsRpcClient('desktop-1', () =>
        world.handle.database.addGamelogEventToDatabase({ created_at: at, type: 'Event', data })
    );
}

describe('ingest dry run', () => {
    it('sends no game-log statement, and counts the desktop’s matching row as matched', async () => {
        world = await ingestWorld({ dryRun: true });
        await desktopWrites('a');
        const reply = await world.send([
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T, 'player-joined', 'Player 1', 'usr_1'),
            line(T, 'event', 'a')
        ]);
        expect(reply.body).toEqual({ acked: 3 });
        expect(await world.rows('gamelog_location')).toBe(0);
        expect(await world.rows('gamelog_join_leave')).toBe(0);
        // Only the desktop's own write is stored.
        expect(await world.rows('gamelog_event')).toBe(1);
        expect(comparator.counts.matched).toBe(1);
        expect(comparator.pending).toBe(2);
    });

    it('logs a row the desktop did not write, with its line, once the play closes', async () => {
        world = await ingestWorld({ dryRun: true });
        await world.send([line(T, 'event', 'server only')]);
        expect(differences()).toEqual([]);
        await world.send([stateEvent(0, false, T1)].map(({ n: _n, ...event }) => event));
        expect(comparator.counts.serverOnly).toBe(1);
        expect(differences()).toHaveLength(1);
        expect(differences()[0][1]).toMatchObject({
            kind: 'serverOnly',
            table: 'gamelog_event',
            n: 1,
            file: FILE,
            line: [FILE, T, 'event', 'server only'],
            desktop: null
        });
    });

    it('logs a row with different columns, and the desktop’s row the server never computed', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        await world.send([line(T, 'location', 'wrld_a:1', 'World A')]);
        await runAsRpcClient('desktop-1', () =>
            world.handle.database.addGamelogLocationToDatabase({
                created_at: T,
                location: 'wrld_a:1',
                worldId: 'wrld_a',
                worldName: 'Another name',
                time: 0,
                groupName: ''
            })
        );
        await desktopWrites('desktop only', T1);
        expect(comparator.counts.differs).toBe(1);
        now += comparator.settleMs;
        comparator.sweep();
        expect(comparator.counts.desktopOnly).toBe(1);
        expect(differences().map(([, detail]) => detail.kind)).toEqual(['differs', 'desktopOnly']);
    });

    it('refuses and logs a config write and any other write a line makes', async () => {
        world = await ingestWorld({ dryRun: true });
        const reply = await world.send([line(T, 'openvr-init'), line(T1, 'desktop-mode')]);
        expect(reply.body).toEqual({ acked: 2 });
        expect(await world.handle.configRepository.getString('isGameNoVR', 'unset')).toBe('unset');
        expect(await world.rows('gamelog_external')).toBe(0);
        expect(refusals().map(([, detail]) => detail.what)).toEqual(['config', 'statement']);
        expect(comparator.counts.refusedWrites).toBe(2);
        // A refused write is not a storage failure: nothing is retried or dead-lettered.
        expect(await world.rows('device_dead_letter')).toBe(0);
    });

    it('logs comparisons still waiting at shutdown as unsettled, not as differences', async () => {
        const info = vi.spyOn(log, 'info');
        world = await ingestWorld({ dryRun: true });
        await world.send([line(T, 'event', 'waiting')]);
        comparator.stop();
        expect(differences()).toEqual([]);
        expect(info.mock.calls.find(([message]) => message.includes('unsettled'))?.[1]).toEqual({
            keys: [['gamelog_event', T, 'waiting']]
        });
    });

    it('computes the rows a live desktop writes for a world change, without setting the server’s game state', async () => {
        world = await ingestWorld({ dryRun: true });
        const lines = [
            line(T, 'location', 'wrld_a:1', 'World A'),
            line(T1, 'player-joined', 'Player 1', 'usr_1'),
            line(T2, 'location', 'wrld_b:1', 'World B')
        ];
        await world.send([state(true, T), ...lines]);
        await liveDesktop().run(...lines);
        // Both locations, the join, and the end of the first instance: its "left" row and its time.
        expect(comparator.counts).toMatchObject({ matched: 5, serverOnly: 0, desktopOnly: 0, differs: 0 });
        expect(comparator.pending).toBe(0);
        expect(differences()).toEqual([]);
    });

    it('pairs the rows of a stop with the desktop’s, written at its own clock a moment apart', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T1, 'player-joined', 'Player 1', 'usr_1')];
        const desktop = liveDesktop();
        await desktop.run(...lines);
        await world.send([state(true, T), ...lines, state(false, T3)]);
        // The desktop's loop sees the stop 1.2 s after the reader did.
        await desktop.stop('2026-12-10T10:00:04.200Z');
        now += comparator.settleMs;
        comparator.sweep();
        expect(comparator.counts).toMatchObject({
            matched: 4,
            explained: 0,
            desktopOnly: 0,
            serverOnly: 0,
            differs: 0
        });
        expect(differences()).toEqual([]);
        const device = world.channel.registry.get(world.device.deviceId);
        expect(device.replayContext).toMatchObject({ location: '', players: [] });
    });

    it('also when the desktop writes them before the server reaches the stop', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T1, 'player-joined', 'Player 1', 'usr_1')];
        const desktop = liveDesktop();
        await desktop.run(...lines);
        await world.send([state(true, T), ...lines]);
        await desktop.stop('2026-12-10T10:00:02.500Z');
        await world.send([state(false, T3)]);
        now += comparator.settleMs;
        comparator.sweep();
        expect(comparator.counts).toMatchObject({ matched: 4, desktopOnly: 0, serverOnly: 0, differs: 0 });
    });

    it('reports a stop the desktop ended much later as two differences', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T1, 'player-joined', 'Player 1', 'usr_1')];
        const desktop = liveDesktop();
        await desktop.run(...lines);
        await world.send([state(true, T), ...lines, state(false, T3)]);
        await desktop.stop('2026-12-10T10:01:00.000Z');
        now += comparator.settleMs;
        comparator.sweep();
        expect(comparator.counts).toMatchObject({ matched: 2, serverOnly: 1, desktopOnly: 1, differs: 1 });
    });

    it('counts what the desktop writes when a session opens as explained', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        // A replay with the game stopped leaves a player in the context; the desktop's start flow ends that instance.
        const lines = [line(T, 'location', 'wrld_a:1', 'World A'), line(T1, 'player-joined', 'Player 1', 'usr_1')];
        await world.send([...lines]);
        await desktopStops();
        await world.send([state(true, T3)]);
        now += comparator.settleMs;
        comparator.sweep();
        expect(comparator.counts).toMatchObject({ explained: 2, desktopOnly: 0 });
    });

    it('reports a "left" row the server adds at the end of a play when the desktop already ended that player there', async () => {
        let now = 0;
        comparator = new DryRunComparator({ now: () => now });
        setDryRunComparator(comparator);
        world = await ingestWorld({ dryRun: true });
        await world.send([
            replayed(T, 'location', 'wrld_a:1', 'World A'),
            replayed(T1, 'player-joined', 'Player 1', 'usr_1')
        ]);
        // The desktop saw the player leave; the server, missing that line, ends them again when the play ends.
        await runAsRpcClient('desktop-1', () =>
            world.handle.database.addGamelogJoinLeaveToDatabase({
                created_at: T2,
                type: 'OnPlayerLeft',
                displayName: 'Player 1',
                location: 'wrld_a:1',
                userId: 'usr_1',
                time: 1000
            })
        );
        await world.send([lineIn('output_log_2026-12-10_11-00-00.txt', T3, 'event', 'the next launch')]);
        now += comparator.settleMs;
        comparator.sweep();
        const serverOnly = differences().filter(([, detail]) => detail.kind === 'serverOnly');
        expect(serverOnly.map(([, detail]) => detail.server)).toContainEqual(
            expect.objectContaining({ type: 'OnPlayerLeft', displayName: 'Player 1', created_at: T1 })
        );
    });
});
