/**
 * What the device-ingest tests share: a scratch database with a device
 * channel whose sink is device ingest, and a small stand-in for upstream's
 * game-log flow that writes through the real `database` facade, so the
 * commit gate, the call scopes and the dead letters are the server's own.
 *
 * The stand-in is not upstream's flow: the tests built on it prove when
 * ingest runs a line, with which instance, and what it does around a
 * failure, not which rows upstream writes for it. Upstream's own flow under
 * ingest is covered by the scenarios (`server/test/scenarios/`), by
 * `youtube-title.test.ts` and `line-memory.test.ts`, and the order of its game
 * start and stop is pinned by `server/test/contract/game-running-flow.test.ts`.
 */
import { randomUUID } from 'node:crypto';

import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import { createDeviceChannel } from '../../src/device/channel.ts';
import {
    createDeviceIngest,
    type DeviceIngest,
    type DeviceIngestOptions,
    type UpstreamGame,
    type UpstreamIngest
} from '../../src/ingest/device-ingest.ts';
import type { LocationStoreLike } from '../../src/ingest/replay-context.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { GateMessage } from '../../src/commit/gate.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';
import { batch, hello } from '../device/fixtures.ts';

export type Calls = { type: string; dt?: string; location: string; players: string[] }[];

/** Upstream's `lastLocation`, as the shared store holds it. */
export function fakeLocationStore(): LocationStoreLike {
    return {
        lastLocation: { date: null, location: 'shared', name: '', playerList: new Map(), friendList: new Map() },
        setLastLocation(value) {
            this.lastLocation = value;
        }
    };
}

/** The fake game's own record of what the flows were asked, and what a rebuild looked up. */
export type FakeGame = UpstreamGame & {
    gameStore: UpstreamGame['gameStore'] & { lastSession: { durationMs: number; offlineAt: number } | null };
    user: Record<string, any>;
    flowCalls: { running: boolean; steamVR: boolean }[];
    friends: Set<string>;
    names: Map<string, string>;
    lookedUp: string[];
    loadedCount: number;
};

/**
 * A stand-in for upstream's game state: the game store, the current user's
 * session times, and `runUpdateIsGameRunningFlow` as upstream runs it. On a
 * change it sets the flag, marks the user's session started or stopped at the
 * server's clock (on a stop, after storing the session's length to that
 * clock), then runs the reset flow with no time. The order is upstream's,
 * pinned by `server/test/contract/game-running-flow.test.ts`.
 */
export function fakeGame(
    configRepository: { setString(key: string, value: string): Promise<void> },
    runLastLocationResetFlow: (dt?: string) => Promise<void>,
    { running = false }: { running?: boolean } = {}
): FakeGame {
    const gameStore = {
        isGameRunning: running,
        isSteamVRRunning: false,
        lastSession: null as { durationMs: number; offlineAt: number } | null,
        setIsGameRunning(value: boolean) {
            this.isGameRunning = value;
        },
        setLastSession(durationMs: number, offlineAt: number) {
            this.lastSession = { durationMs, offlineAt };
        }
    };
    const user: Record<string, any> = { id: 'usr_self' };
    const game: FakeGame = {
        gameStore,
        user,
        flowCalls: [],
        friends: new Set(),
        names: new Map(),
        lookedUp: [],
        loadedCount: 0,
        currentUser: () => user,
        async storeLastSession(durationMs, offlineAt) {
            await configRepository.setString('VRCX_lastGameSessionMs', String(durationMs));
            await configRepository.setString('VRCX_lastGameOfflineAt', String(offlineAt));
        },
        async runUpdateIsGameRunningFlow(isGameRunning, isSteamVRRunning) {
            game.flowCalls.push({ running: isGameRunning, steamVR: isSteamVRRunning });
            if (isGameRunning !== gameStore.isGameRunning) {
                gameStore.isGameRunning = isGameRunning;
                const now = Date.now();
                if (isGameRunning) {
                    user.$online_for = now;
                    user.$offline_for = null;
                    user.$previousAvatarSwapTime = now;
                } else {
                    if (user.$online_for > 0) {
                        gameStore.setLastSession(now - user.$online_for, now);
                        await configRepository.setString('VRCX_lastGameSessionMs', String(now - user.$online_for));
                        await configRepository.setString('VRCX_lastGameOfflineAt', String(now));
                    }
                    user.$online_for = 0;
                    user.$offline_for = now;
                    user.$previousAvatarSwapTime = null;
                }
                await runLastLocationResetFlow();
            }
            gameStore.isSteamVRRunning = isSteamVRRunning;
        },
        players: {
            isFriend: (userId) => game.friends.has(userId),
            userIdByName: (displayName) => game.names.get(displayName) ?? '',
            lookUp: (userId) => {
                game.lookedUp.push(userId);
            },
            loaded: () => {
                game.loadedCount++;
            }
        }
    };
    return game;
}

/**
 * A stand-in for `addGameLogEntry` and `runLastLocationResetFlow`: the rows
 * upstream writes for the types the tests send, and the player list it keeps.
 * The reset flow ends the instance in `lastLocation`: a "left" row for each
 * player still there, and the location's time. With the game running (an
 * open session, or `running` for the desktop's own), a world change runs the
 * reset flow itself, as upstream's live path does.
 */
export function fakeGameLog(
    { database, configRepository }: { database: Record<string, any>; configRepository: any },
    locationStore: LocationStoreLike,
    calls: Calls,
    { running = false }: { running?: boolean } = {}
) {
    const settings: {
        gameLogDisabled: boolean;
        /** Whether the server has signed in, so the notification source acts */
        signedIn: boolean;
        during?: (gameLog: any) => Promise<void> | void;
    } = {
        gameLogDisabled: false,
        signedIn: true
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
    const game = fakeGame(configRepository, runLastLocationResetFlow, { running });
    /** Upstream's in-memory media state, which a retry reads */
    const memory = { lastVideoUrl: '' };
    function saveMemory() {
        const saved = { ...memory };
        return () => Object.assign(memory, saved);
    }
    async function addGameLogEntry(gameLog: any, location: string) {
        if (settings.gameLogDisabled) {
            return;
        }
        await settings.during?.(gameLog);
        const players = locationStore.lastLocation.playerList as Map<string, any>;
        calls.push({ type: gameLog.type, dt: gameLog.dt, location, players: [...players.keys()] });
        switch (gameLog.type) {
            case 'location':
                if (game.gameStore.isGameRunning) {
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
            case 'video-play': {
                // As upstream does: a malformed URL throws, and the video already playing is not stored again.
                const videoUrl = decodeURI(gameLog.videoUrl);
                if (memory.lastVideoUrl === videoUrl) {
                    break;
                }
                memory.lastVideoUrl = videoUrl;
                await database.addGamelogVideoPlayToDatabase({
                    created_at: gameLog.dt,
                    videoUrl,
                    videoName: '',
                    videoId: '',
                    location,
                    displayName: gameLog.displayName ?? '',
                    userId: ''
                });
                break;
            }
            case 'event':
                await database.addGamelogEventToDatabase({
                    created_at: gameLog.dt,
                    type: 'Event',
                    data: gameLog.event
                });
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
    return { addGameLogEntry, runLastLocationResetFlow, parseRawGameLog, settings, game, saveMemory, memory };
}

/**
 * A scratch database behind the writer worker, as `serve` opens it: each statement is tracked by its call's scope.
 *
 * @param publish Given what the commit gate announces to clients, as the sync hub is in `serve`
 */
export async function workerDatabase(publish?: (message: any) => unknown) {
    const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-ingest-'));
    const handle: any = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker',
        publish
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

/** A scratch database with a channel whose sink is device ingest; `published` holds what the gate announced. */
export async function ingestWorld(options: Partial<DeviceIngestOptions> = {}) {
    const published: GateMessage[] = [];
    const db = await workerDatabase((message) => published.push(message));
    const locationStore = fakeLocationStore();
    const calls: Calls = [];
    const fake = fakeGameLog(db.handle, locationStore, calls);
    let ingest: DeviceIngest;
    /** What reached the game-log notification source, from a line or the backfill */
    const notifications: { dt: string; json: string }[] = [];
    const upstream = (): UpstreamIngest => ({
        ...fake,
        locationStore,
        currentUserId: () => db.handle.dbVars.userId,
        gameLogDisabled: () => fake.settings.gameLogDisabled,
        notificationsReady: () => fake.settings.signedIn,
        async handleGameLogNotification(gameLog: { dt: string; json: string }) {
            notifications.push(gameLog);
            // As the fork's source does: it records when the game received the notification.
            await db.handle.database.recordNotificationDelivery({
                id: JSON.parse(gameLog.json).id,
                type: 'invite',
                senderUsername: '',
                createdAt: gameLog.dt,
                source: 'log',
                at: gameLog.dt
            });
        }
    });
    const newChannel = () =>
        createDeviceChannel(() => db.handle.sql, {
            sink: (sessions) => {
                ingest = createDeviceIngest({
                    sessions,
                    sql: () => db.handle.sql,
                    upstream,
                    retryDelaysMs: [0, 0, 0, 0, 0],
                    ...options
                });
                return ingest;
            }
        });
    let channel = newChannel();
    const device = hello({ deviceId: randomUUID() });
    await channel.hello(device);
    let next = 1;
    return {
        ...db,
        published,
        get channel() {
            return channel;
        },
        device,
        locationStore,
        calls,
        notifications,
        settings: fake.settings,
        game: fake.game,
        /** Upstream as this world's ingest sees it, for another channel over the same database */
        upstream,
        get ingest() {
            return ingest;
        },
        /**
         * The server restarts: a new channel and ingest over the same database, upstream's memory empty, and the
         * device says hello again. Later events are numbered on from what the server stored.
         */
        async restart() {
            locationStore.setLastLocation({
                date: 0,
                location: '',
                name: '',
                playerList: new Map(),
                friendList: new Map()
            });
            fake.game.gameStore.setIsGameRunning(false);
            channel = newChannel();
            const reply = await channel.hello(device);
            next = (reply.body as { lastN: number }).lastN + 1;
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
