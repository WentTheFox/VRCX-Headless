/**
 * What the device-ingest tests share: a scratch database with a device
 * channel whose sink is device ingest, and a small stand-in for upstream's
 * game-log flow that writes through the real `database` facade, so the dry
 * run's capture, the call scopes and the dead letters are the server's own.
 */
import { randomUUID } from 'node:crypto';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { createDeviceChannel } from '../../src/device/channel.ts';
import { createDeviceIngest, type DeviceIngest, type DeviceIngestOptions } from '../../src/ingest/device-ingest.ts';
import type { LocationStoreLike } from '../../src/ingest/replay-context.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { migrate, openDatabase } from '../../src/db/database.ts';
import { batch, hello } from '../device/fixtures.ts';

export type Calls = { type: string; location: string; players: string[] }[];

/** Upstream's `lastLocation`, as the shared store holds it. */
export function fakeLocationStore(): LocationStoreLike {
    return {
        lastLocation: { date: null, location: 'shared', name: '', playerList: new Map(), friendList: new Map() },
        setLastLocation(value) {
            this.lastLocation = value;
        }
    };
}

/**
 * A stand-in for `addGameLogEntry` and `runLastLocationResetFlow`: the rows
 * upstream writes for the types the tests send, and the player list it keeps.
 * The reset flow ends the instance in `lastLocation`: a "left" row for each
 * player still there, and the location's time. `running` plays the desktop
 * with its game running, whose world change runs the reset flow itself.
 */
export function fakeGameLog(
    { database, configRepository, sql }: { database: Record<string, any>; configRepository: any; sql: any },
    locationStore: LocationStoreLike,
    calls: Calls,
    { running = false }: { running?: boolean } = {}
) {
    const settings: { gameLogDisabled: boolean; during?: (gameLog: any) => Promise<void> | void } = {
        gameLogDisabled: false
    };
    async function runLastLocationResetFlow(dt?: string) {
        const at = dt ?? new Date().toJSON();
        const last = locationStore.lastLocation;
        await database.addGamelogJoinLeaveBulk(
            [...last.playerList.values()].map((player: any) => ({
                created_at: at,
                type: 'OnPlayerLeft',
                displayName: player.displayName,
                location: last.location,
                userId: player.userId,
                time: Date.parse(at) - player.joinTime
            }))
        );
        if (last.date > 0) {
            database.updateGamelogLocationTimeToDatabase({
                time: Date.parse(at) - last.date,
                created_at: new Date(last.date).toJSON()
            });
        }
        locationStore.setLastLocation({
            date: 0,
            location: '',
            name: '',
            playerList: new Map(),
            friendList: new Map()
        });
    }
    async function addGameLogEntry(gameLog: any, location: string) {
        if (settings.gameLogDisabled) {
            return;
        }
        await settings.during?.(gameLog);
        const players = locationStore.lastLocation.playerList as Map<string, any>;
        calls.push({ type: gameLog.type, location, players: [...players.keys()] });
        switch (gameLog.type) {
            case 'location':
                if (running) {
                    await runLastLocationResetFlow(gameLog.dt);
                    locationStore.setLastLocation({
                        date: Date.parse(gameLog.dt),
                        location: gameLog.location,
                        name: gameLog.worldName,
                        playerList: new Map(),
                        friendList: new Map()
                    });
                }
                await database.addGamelogLocationToDatabase({
                    created_at: gameLog.dt,
                    location: gameLog.location,
                    worldId: gameLog.location.split(':')[0],
                    worldName: gameLog.worldName,
                    time: 0,
                    groupName: ''
                });
                break;
            case 'player-left': {
                const player = players.get(gameLog.userId);
                if (player === undefined) {
                    break;
                }
                players.delete(gameLog.userId);
                await database.addGamelogJoinLeaveToDatabase({
                    created_at: gameLog.dt,
                    type: 'OnPlayerLeft',
                    displayName: gameLog.displayName,
                    location,
                    userId: gameLog.userId,
                    time: Date.parse(gameLog.dt) - player.joinTime
                });
                break;
            }
            case 'player-joined':
                locationStore.lastLocation.playerList.set(gameLog.userId, {
                    displayName: gameLog.displayName,
                    userId: gameLog.userId,
                    joinTime: Date.parse(gameLog.dt)
                });
                await database.addGamelogJoinLeaveToDatabase({
                    created_at: gameLog.dt,
                    type: 'OnPlayerJoined',
                    displayName: gameLog.displayName,
                    location,
                    userId: gameLog.userId,
                    time: 0
                });
                break;
            case 'video-play':
                // As upstream does: a malformed URL throws.
                decodeURI(gameLog.videoUrl);
                break;
            case 'event':
                await database.addGamelogEventToDatabase({
                    created_at: gameLog.dt,
                    type: 'Event',
                    data: gameLog.event
                });
                break;
            case 'openvr-init':
                // As upstream does, a config write.
                await configRepository.setBool('isGameNoVR', false);
                break;
            case 'desktop-mode':
                // Any other write a line could reach, sent without waiting.
                void sql.ExecuteNonQuery(
                    `INSERT INTO gamelog_external (created_at, message) VALUES ('${gameLog.dt}', 'x')`
                );
                break;
        }
    }
    function parseRawGameLog(dt: string, type: string, args: string[]) {
        const fields: Record<string, string[]> = {
            location: ['location', 'worldName'],
            'player-joined': ['displayName', 'userId'],
            'player-left': ['displayName', 'userId'],
            'video-play': ['videoUrl', 'displayName'],
            event: ['event']
        };
        const gameLog: Record<string, unknown> = { dt, type };
        (fields[type] ?? []).forEach((name, i) => {
            gameLog[name] = args[i];
        });
        return gameLog;
    }
    return { addGameLogEntry, runLastLocationResetFlow, parseRawGameLog, settings };
}

/** A scratch database behind the writer worker, as `serve` opens it: each statement is tracked by its call's scope. */
export async function workerDatabase() {
    const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-ingest-'));
    const handle: any = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker'
    });
    await migrate(handle);
    return {
        handle,
        async close() {
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
}

/** A scratch database with a channel whose sink is device ingest. */
export async function ingestWorld(options: Partial<DeviceIngestOptions> = {}) {
    const db = await workerDatabase();
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    const fake = fakeGameLog(db.handle, locationStore, calls);
    let ingest: DeviceIngest;
    const channel = createDeviceChannel(() => db.handle.sql, {
        sink: (sessions) => {
            ingest = createDeviceIngest({
                sessions,
                sql: () => db.handle.sql,
                upstream: () => ({ ...fake, locationStore, gameLogDisabled: () => fake.settings.gameLogDisabled }),
                dryRun: false,
                retryDelaysMs: [0, 0, 0, 0, 0],
                ...options
            });
            return ingest;
        }
    });
    const device = hello({ deviceId: randomUUID() });
    await channel.hello(device);
    let next = 1;
    return {
        ...db,
        channel,
        device,
        locationStore,
        calls,
        settings: fake.settings,
        get ingest() {
            return ingest;
        },
        /** Sends events numbered on from the last. */
        async send(events: Omit<DeviceEventType, 'n'>[]) {
            const numbered = events.map((event, i) => ({ ...event, n: next + i }) as DeviceEventType);
            next += events.length;
            return channel.events(batch(device, numbered[0]?.n ?? next, numbered));
        },
        rows: async (table: string) => (await db.handle.sql.Execute(`SELECT COUNT(*) FROM ${table}`))[0][0] as number
    };
}

export const FILE = 'output_log_2026-12-10_10-00-00.txt';

export function line(dt: string, type: string, ...args: string[]) {
    return { kind: 'log' as const, replay: false, item: [FILE, dt, type, ...args] };
}

/** A line from another log file: another launch of the game. */
export function lineIn(file: string, dt: string, type: string, ...args: string[]) {
    return { kind: 'log' as const, replay: true, item: [file, dt, type, ...args] };
}

export function replayed(dt: string, type: string, ...args: string[]) {
    return { ...line(dt, type, ...args), replay: true };
}
