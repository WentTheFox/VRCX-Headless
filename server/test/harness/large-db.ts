/**
 * Generates a large VRCX database for the scenarios and benchmarks that need
 * one: a few years of a heavy user's history, with thousands of friends.
 *
 * The schema comes from the server's own `migrate --create`, so it is exactly
 * what upstream's migrations build. The rows are then written through
 * `node:sqlite` directly, in transactions of 10,000: going through upstream's
 * facade would take far longer, and this file is test tooling, not server
 * code, so the rule that only the server's database folder opens a connection
 * does not apply here.
 *
 * Every value comes from one seeded generator in a fixed order, and every date
 * is counted back from a fixed end date, so one seed always gives the same
 * bytes: the test hashes the file to prove it.
 *
 * Run it directly to make a file, as the integration workflow's cache step
 * and the benchmark job do:
 *
 *     node server/test/harness/large-db.ts --out=<path> [--seed=1] [--friends=3000] [--years=4]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { DEFAULT_ACCOUNT } from './fake-vrchat.ts';
import { clientEnv, makeScratchDir, runCli } from './launcher.ts';

/** The seed the workflows cache their file under. Change it and every cached file is rebuilt. */
export const LARGE_DATABASE_SEED = 1;

/** The last day of generated history. Fixed, so a file made today and one made next month match. */
const END = Date.UTC(2026, 11, 1);
const DAY_MS = 24 * 60 * 60 * 1000;
const TRANSACTION_ROWS = 10_000;

export type LargeDatabaseOptions = {
    seed: number;
    /** Where to write the file. It must not exist yet. */
    path: string;
    friends?: number;
    years?: number;
    /** Days of history; overrides `years`, for a small test file. */
    days?: number;
    /** The account the per-user tables belong to: the fake VRChat's, so a harness server can log in to it. */
    userId?: string;
};

export type LargeDatabaseSummary = { path: string; userId: string; userPrefix: string; rows: Record<string, number> };

/** A small, fast, seedable PRNG (mulberry32): the same seed always gives the same sequence. */
export function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Upstream's table prefix for an account (`initUserTables` in `src/services/database/index.js`). */
export function userPrefixOf(userId: string): string {
    const prefix = userId.replaceAll('-', '').replaceAll('_', '');
    return /^\d/.test(prefix) ? `_${prefix}` : prefix;
}

/**
 * Rows per day for a 3,000-friend account, scaled by the friend count for the
 * friend feed. Set from the shape of a heavy user's database: the feed
 * dominates, then joins and leaves.
 */
const PER_DAY = {
    feedGps: 200,
    feedOnlineOffline: 300,
    feedStatus: 40,
    feedAvatar: 60,
    feedBio: 5,
    location: 15,
    joinLeave: 300,
    videoPlay: 10,
    portalSpawn: 2,
    event: 5,
    resourceLoad: 20,
    external: 2,
    notifications: 20,
    notificationsV2: 10,
    avatarsWorn: 3
};

type Random = {
    next: () => number;
    int: (below: number) => number;
    pick: <T>(list: readonly T[]) => T;
    hex: (length: number) => string;
    uuid: () => string;
};

function random(seed: number): Random {
    const next = mulberry32(seed);
    const int = (below: number) => Math.floor(next() * below);
    const hex = (length: number) => {
        let out = '';
        for (let i = 0; i < length; i++) {
            out += int(16).toString(16);
        }
        return out;
    };
    return {
        next,
        int,
        pick: (list) => list[int(list.length)],
        hex,
        // Version 4 in shape, so every id passes the server's user id check.
        uuid: () => `${hex(8)}-${hex(4)}-4${hex(3)}-${'89ab'[int(4)]}${hex(3)}-${hex(12)}`
    };
}

/**
 * About `perDay` rows a day, each at a random time of that day, in time order: ids rise with `created_at`, as in a
 * real file.
 *
 * @yields Each row's `created_at`
 */
function* daily(rng: Random, days: number, perDay: number): Generator<string> {
    const start = END - days * DAY_MS;
    for (let day = 0; day < days; day++) {
        // Vary the day around its mean, so the history is not flat.
        const count = Math.round(perDay * (0.5 + rng.next()));
        const times: number[] = [];
        for (let i = 0; i < count; i++) {
            times.push(start + day * DAY_MS + rng.int(DAY_MS));
        }
        times.sort((a, b) => a - b);
        for (const time of times) {
            yield new Date(time).toISOString();
        }
    }
}

type Friend = { id: string; displayName: string; trustLevel: string };
type World = { id: string; name: string };

const TRUST = ['Visitor', 'New User', 'User', 'Known User', 'Trusted User'] as const;
const STATUS = ['active', 'join me', 'ask me', 'busy', 'offline'] as const;
const REGIONS = ['us', 'use', 'eu', 'jp'] as const;

function location(rng: Random, world: World, owner: Friend): string {
    const instance = 10000 + rng.int(90000);
    const access = rng.pick(['', `~friends(${owner.id})`, `~hidden(${owner.id})`, `~private(${owner.id})`]);
    return `${world.id}:${instance}${access}~region(${rng.pick(REGIONS)})`;
}

function fileUrl(rng: Random): string {
    return `https://api.vrchat.cloud/api/1/file/file_${rng.uuid()}/1/file`;
}

/**
 * Writes rows through one prepared statement, committing every 10,000.
 *
 * @returns The number of rows written
 */
function insertAll(db: DatabaseSync, sql: string, rows: Iterable<unknown[]>): number {
    const statement = db.prepare(sql);
    let count = 0;
    db.exec('BEGIN');
    for (const row of rows) {
        statement.run(...(row as any[]));
        count += 1;
        if (count % TRANSACTION_ROWS === 0) {
            db.exec('COMMIT');
            db.exec('BEGIN');
        }
    }
    db.exec('COMMIT');
    return count;
}

/**
 * Makes a migrated database at `options.path` and fills it.
 */
export async function generateLargeDatabase(options: LargeDatabaseOptions): Promise<LargeDatabaseSummary> {
    const { seed, friends: friendCount = 3000, years = 4, userId = DEFAULT_ACCOUNT.id } = options;
    const days = options.days ?? Math.round(years * 365.25);
    const file = path.resolve(options.path);
    if (existsSync(file)) {
        throw new Error(`Refusing to overwrite ${file}`);
    }
    mkdirSync(path.dirname(file), { recursive: true });

    // The data directory sits beside the file, so the CLI never falls back to the real one.
    const dataDir = `${file}.data`;
    mkdirSync(dataDir, { recursive: true });
    try {
        const env = clientEnv({ VRCX_DATABASE: file, VRCX_DATA_DIR: dataDir, VRCX_DB_BACKUPS: '0' });
        const result = await runCli(['migrate', '--create', `--user=${userId}`], env);
        if (result.code !== 0) {
            throw new Error(`migrate exited ${result.code}\n${result.stdout}\n${result.stderr}`);
        }
    } finally {
        rmSync(dataDir, { recursive: true, force: true });
    }

    const prefix = userPrefixOf(userId);
    const rng = random(seed);
    const scale = friendCount / 3000;
    const perDay = (base: number) => Math.max(1, base * scale);
    const rows: Record<string, number> = {};

    const friends: Friend[] = [];
    for (let i = 0; i < friendCount; i++) {
        friends.push({
            id: `usr_${rng.uuid()}`,
            displayName: `Friend ${String(i + 1).padStart(4, '0')}`,
            trustLevel: rng.pick(TRUST)
        });
    }
    const worlds: World[] = [];
    for (let i = 0; i < Math.max(20, Math.round(friendCount / 3)); i++) {
        worlds.push({ id: `wrld_${rng.uuid()}`, name: `World ${String(i + 1).padStart(4, '0')}` });
    }
    // Players met in instances: friends and strangers alike.
    const players: Friend[] = [...friends];
    for (let i = 0; i < friendCount * 3; i++) {
        players.push({
            id: `usr_${rng.uuid()}`,
            displayName: `Player ${String(i + 1).padStart(5, '0')}`,
            trustLevel: ''
        });
    }

    const db = new DatabaseSync(file);
    try {
        // A generated file can be made again, so it need not survive a power cut.
        db.exec('PRAGMA synchronous=OFF');
        rows[`${prefix}_friend_log_current`] = insertAll(
            db,
            `INSERT INTO ${prefix}_friend_log_current (user_id, display_name, trust_level, friend_number) VALUES (?, ?, ?, ?)`,
            friends.map((friend, i) => [friend.id, friend.displayName, friend.trustLevel, i + 1])
        );

        // Each friend was added once, spread over the history; some later changed name or rank.
        rows[`${prefix}_friend_log_history`] = insertAll(
            db,
            `INSERT INTO ${prefix}_friend_log_history (created_at, type, user_id, display_name, previous_display_name, trust_level, previous_trust_level, friend_number) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                const start = END - days * DAY_MS;
                const step = (days * DAY_MS) / Math.max(1, friendCount);
                for (let i = 0; i < friends.length; i++) {
                    const friend = friends[i];
                    const at = new Date(start + Math.floor(i * step)).toISOString();
                    yield [at, 'Friend', friend.id, friend.displayName, '', friend.trustLevel, '', i + 1];
                    if (rng.next() < 0.3) {
                        const later = new Date(start + Math.floor(i * step) + rng.int(DAY_MS)).toISOString();
                        yield [
                            later,
                            'DisplayName',
                            friend.id,
                            friend.displayName,
                            `Old ${friend.displayName}`,
                            '',
                            '',
                            i + 1
                        ];
                    }
                }
            })()
        );

        rows[`${prefix}_feed_gps`] = insertAll(
            db,
            `INSERT INTO ${prefix}_feed_gps (created_at, user_id, display_name, location, world_name, previous_location, time, group_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, perDay(PER_DAY.feedGps))) {
                    const friend = rng.pick(friends);
                    const world = rng.pick(worlds);
                    yield [
                        at,
                        friend.id,
                        friend.displayName,
                        location(rng, world, friend),
                        world.name,
                        '',
                        rng.int(3_600_000),
                        ''
                    ];
                }
            })()
        );

        rows[`${prefix}_feed_online_offline`] = insertAll(
            db,
            `INSERT INTO ${prefix}_feed_online_offline (created_at, user_id, display_name, type, location, world_name, time, group_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, perDay(PER_DAY.feedOnlineOffline))) {
                    const friend = rng.pick(friends);
                    const online = rng.next() < 0.5;
                    yield [
                        at,
                        friend.id,
                        friend.displayName,
                        online ? 'Online' : 'Offline',
                        online ? 'private' : '',
                        '',
                        online ? 0 : rng.int(14_400_000),
                        ''
                    ];
                }
            })()
        );

        rows[`${prefix}_feed_status`] = insertAll(
            db,
            `INSERT INTO ${prefix}_feed_status (created_at, user_id, display_name, status, status_description, previous_status, previous_status_description) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, perDay(PER_DAY.feedStatus))) {
                    const friend = rng.pick(friends);
                    yield [
                        at,
                        friend.id,
                        friend.displayName,
                        rng.pick(STATUS),
                        `Status ${rng.int(1000)}`,
                        rng.pick(STATUS),
                        ''
                    ];
                }
            })()
        );

        rows[`${prefix}_feed_avatar`] = insertAll(
            db,
            `INSERT INTO ${prefix}_feed_avatar (created_at, user_id, display_name, owner_id, avatar_name, current_avatar_image_url, current_avatar_thumbnail_image_url, previous_current_avatar_image_url, previous_current_avatar_thumbnail_image_url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, perDay(PER_DAY.feedAvatar))) {
                    const friend = rng.pick(friends);
                    const owner = rng.pick(players);
                    const image = fileUrl(rng);
                    yield [
                        at,
                        friend.id,
                        friend.displayName,
                        owner.id,
                        `Avatar ${rng.int(5000)}`,
                        image,
                        `${image}/256`,
                        '',
                        ''
                    ];
                }
            })()
        );

        rows[`${prefix}_feed_bio`] = insertAll(
            db,
            `INSERT INTO ${prefix}_feed_bio (created_at, user_id, display_name, bio, previous_bio, bio_links, previous_bio_links) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, perDay(PER_DAY.feedBio))) {
                    const friend = rng.pick(friends);
                    yield [at, friend.id, friend.displayName, `Bio ${rng.hex(24)}`, `Bio ${rng.hex(24)}`, '[]', '[]'];
                }
            })()
        );

        // The game log: one visit at a time, players joining and leaving while it lasts.
        const visits: { at: string; location: string; world: World }[] = [];
        rows.gamelog_location = insertAll(
            db,
            'INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) VALUES (?, ?, ?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.location)) {
                    const world = rng.pick(worlds);
                    const visit = { at, location: location(rng, world, rng.pick(friends)), world };
                    visits.push(visit);
                    yield [at, visit.location, world.id, world.name, rng.int(7_200_000), ''];
                }
            })()
        );

        const visitAt = (at: string) => {
            // The visit in progress at `at`: the last one that started at or before it.
            let low = 0;
            let high = visits.length - 1;
            while (low < high) {
                const mid = (low + high + 1) >> 1;
                if (visits[mid].at <= at) {
                    low = mid;
                } else {
                    high = mid - 1;
                }
            }
            return visits[low];
        };

        rows.gamelog_join_leave = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_join_leave (created_at, type, display_name, location, user_id, time) VALUES (?, ?, ?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.joinLeave)) {
                    const player = rng.pick(players);
                    const joined = rng.next() < 0.5;
                    yield [
                        at,
                        joined ? 'OnPlayerJoined' : 'OnPlayerLeft',
                        player.displayName,
                        visitAt(at).location,
                        player.id,
                        joined ? 0 : rng.int(3_600_000)
                    ];
                }
            })()
        );

        rows.gamelog_video_play = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_video_play (created_at, video_url, video_name, video_id, location, display_name, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.videoPlay)) {
                    const player = rng.pick(players);
                    const id = rng.hex(11);
                    yield [
                        at,
                        `https://www.youtube.com/watch?v=${id}`,
                        `Video ${id}`,
                        id,
                        visitAt(at).location,
                        player.displayName,
                        player.id
                    ];
                }
            })()
        );

        rows.gamelog_portal_spawn = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_portal_spawn (created_at, display_name, location, user_id, instance_id, world_name) VALUES (?, ?, ?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.portalSpawn)) {
                    const player = rng.pick(players);
                    const world = rng.pick(worlds);
                    yield [
                        at,
                        player.displayName,
                        visitAt(at).location,
                        player.id,
                        location(rng, world, player),
                        world.name
                    ];
                }
            })()
        );

        rows.gamelog_event = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_event (created_at, data) VALUES (?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.event)) {
                    yield [at, `Event ${rng.hex(16)}`];
                }
            })()
        );

        rows.gamelog_resource_load = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_resource_load (created_at, resource_url, resource_type, location) VALUES (?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.resourceLoad)) {
                    yield [
                        at,
                        `https://example.invalid/${rng.hex(16)}.png`,
                        rng.pick(['ImageLoad', 'StringLoad']),
                        visitAt(at).location
                    ];
                }
            })()
        );

        rows.gamelog_external = insertAll(
            db,
            'INSERT OR IGNORE INTO gamelog_external (created_at, message, display_name, user_id, location) VALUES (?, ?, ?, ?, ?)',
            (function* () {
                for (const at of daily(rng, days, PER_DAY.external)) {
                    const player = rng.pick(players);
                    yield [at, `External ${rng.hex(12)}`, player.displayName, player.id, visitAt(at).location];
                }
            })()
        );

        rows[`${prefix}_notifications`] = insertAll(
            db,
            `INSERT INTO ${prefix}_notifications (id, created_at, type, sender_user_id, sender_username, receiver_user_id, message, world_id, world_name, image_url, invite_message, request_message, response_message, expired) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, PER_DAY.notifications)) {
                    const friend = rng.pick(friends);
                    const type = rng.pick(['friendRequest', 'invite', 'requestInvite', 'groupChange'] as const);
                    const world = rng.pick(worlds);
                    const group = type === 'groupChange';
                    yield [
                        `not_${rng.uuid()}`,
                        at,
                        type,
                        group ? `grp_${rng.uuid()}` : friend.id,
                        group ? `Group ${rng.int(500)}` : friend.displayName,
                        userId,
                        `Message ${rng.hex(8)}`,
                        type === 'invite' ? location(rng, world, friend) : '',
                        type === 'invite' ? world.name : '',
                        group ? fileUrl(rng) : '',
                        '',
                        '',
                        '',
                        rng.int(2)
                    ];
                }
            })()
        );

        rows[`${prefix}_notifications_v2`] = insertAll(
            db,
            `INSERT INTO ${prefix}_notifications_v2 (id, created_at, updated_at, expires_at, type, link, link_text, message, title, image_url, seen, sender_user_id, sender_username, data, responses, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, PER_DAY.notificationsV2)) {
                    const groupId = `grp_${rng.uuid()}`;
                    const groupName = `Group ${rng.int(500)}`;
                    yield [
                        `ntf_${rng.uuid()}`,
                        at,
                        at,
                        '',
                        rng.pick(['group.announcement', 'group.informative', 'group.invite']),
                        `group:${groupId}`,
                        groupName,
                        `Announcement ${rng.hex(8)}`,
                        groupName,
                        fileUrl(rng),
                        rng.int(2),
                        groupId,
                        groupName,
                        JSON.stringify({ groupId, groupName }),
                        '[]',
                        '{}'
                    ];
                }
            })()
        );

        // Avatars the account wore, and the cache rows upstream keeps for avatars and worlds it has looked at.
        const avatars: { id: string; name: string; author: Friend }[] = [];
        rows[`${prefix}_avatar_history`] = insertAll(
            db,
            `INSERT OR REPLACE INTO ${prefix}_avatar_history (avatar_id, created_at, time) VALUES (?, ?, ?)`,
            (function* () {
                for (const at of daily(rng, days, PER_DAY.avatarsWorn)) {
                    const avatar = {
                        id: `avtr_${rng.uuid()}`,
                        name: `Avatar ${rng.int(5000)}`,
                        author: rng.pick(players)
                    };
                    avatars.push(avatar);
                    yield [avatar.id, at, rng.int(7_200_000)];
                }
            })()
        );

        const cacheRow = (id: string, name: string, author: Friend, at: string) => {
            const image = fileUrl(rng);
            return [
                id,
                at,
                author.id,
                author.displayName,
                at,
                `Description ${rng.hex(8)}`,
                image,
                name,
                'public',
                `${image}/256`,
                at,
                1 + rng.int(20)
            ];
        };
        const cacheColumns =
            '(id, added_at, author_id, author_name, created_at, description, image_url, name, release_status, thumbnail_image_url, updated_at, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
        const cacheAt = (i: number, count: number) =>
            new Date(END - days * DAY_MS + Math.floor(((i + 1) * days * DAY_MS) / (count + 1))).toISOString();
        rows.cache_avatar = insertAll(
            db,
            `INSERT INTO cache_avatar ${cacheColumns}`,
            avatars.map((avatar, i) => cacheRow(avatar.id, avatar.name, avatar.author, cacheAt(i, avatars.length)))
        );
        rows.cache_world = insertAll(
            db,
            `INSERT INTO cache_world ${cacheColumns}`,
            worlds.map((world, i) => cacheRow(world.id, world.name, rng.pick(players), cacheAt(i, worlds.length)))
        );

        rows[`${prefix}_moderation`] = insertAll(
            db,
            `INSERT INTO ${prefix}_moderation (user_id, updated_at, display_name, block, mute) VALUES (?, ?, ?, ?, ?)`,
            players
                .slice(friendCount, friendCount + Math.max(1, Math.round(friendCount / 10)))
                .map((player, i, list) => {
                    const block = rng.next() < 0.5 ? 1 : 0;
                    return [player.id, cacheAt(i, list.length), player.displayName, block, block ? 0 : 1];
                })
        );

        // Fold the write-ahead log into the file, so the file alone is the database.
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
        db.close();
    }
    return { path: file, userId, userPrefix: prefix, rows };
}

/**
 * The large database for a scenario or benchmark: the file in `VRCX_LARGE_DATABASE` (the workflows' cached copy),
 * else one generated now into a temporary directory, which `remove` deletes. Callers copy it before writing.
 */
export async function largeDatabase(): Promise<{ path: string; remove: () => void }> {
    const cached = process.env.VRCX_LARGE_DATABASE;
    if (cached) {
        if (!existsSync(cached)) {
            throw new Error(`VRCX_LARGE_DATABASE names ${cached}, which does not exist`);
        }
        return { path: cached, remove: () => {} };
    }
    const scratch = makeScratchDir('vrcx-large-db-');
    try {
        const summary = await generateLargeDatabase({ seed: LARGE_DATABASE_SEED, path: scratch.databasePath });
        return { path: summary.path, remove: scratch.remove };
    } catch (err) {
        scratch.remove();
        throw err;
    }
}

/** SHA-256 of a file, hex. */
export function hashFile(file: string): string {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
}

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            out: { type: 'string' },
            seed: { type: 'string', default: String(LARGE_DATABASE_SEED) },
            friends: { type: 'string', default: '3000' },
            years: { type: 'string', default: '4' }
        }
    });
    if (!values.out) {
        console.error('Usage: node server/test/harness/large-db.ts --out=<path> [--seed=N] [--friends=N] [--years=N]');
        process.exit(2);
    }
    const started = Date.now();
    const summary = await generateLargeDatabase({
        seed: Number(values.seed),
        path: values.out,
        friends: Number(values.friends),
        years: Number(values.years)
    });
    const total = Object.values(summary.rows).reduce((sum, count) => sum + count, 0);
    for (const [table, count] of Object.entries(summary.rows)) {
        console.log(`${String(count).padStart(9)}  ${table}`);
    }
    console.log(`${total} rows in ${((Date.now() - started) / 1000).toFixed(1)} s: ${summary.path}`);
    console.log(`sha256 ${hashFile(summary.path)}`);
}
