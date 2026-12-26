/**
 * What the scenario files share: a fake VRChat, a template database and a
 * server, started when a scenario of the file first asks for them, so a file
 * whose scenarios are all skipped starts nothing, and stopped after the file.
 * Scenarios that kill their server or need a fresh database start their own
 * from the same template with `own()`.
 */
import { DatabaseSync } from 'node:sqlite';

import { afterAll } from 'vitest';

import { startHeadlessClient, type HeadlessClient, type HeadlessClientKind } from '../harness/headless-client/index.ts';
import {
    connect,
    largeDatabase,
    prepareTemplateDatabase,
    restartServer,
    startFakeVRChat,
    startServer,
    userPrefixOf,
    waitFor,
    type FakeFriend,
    type FakeVRChat,
    type FakeVRChatScript,
    type ScriptedClient,
    type ServerUnderTest,
    type StartServerOptions,
    type SyncStream,
    type Template
} from '../harness/index.ts';

export type ScenarioWorld = { fake: FakeVRChat; template: Template; server: ServerUnderTest };

export type ScenarioServerOptions = {
    fake?: FakeVRChatScript;
    env?: NodeJS.ProcessEnv;
    preloads?: string[];
    /** Start from a copy of the large database. */
    largeDatabase?: boolean;
};

export type ScenarioServer = {
    /** The file's shared world, started on first use. */
    get: () => Promise<ScenarioWorld>;
    /** Another server on a fresh copy of the template, stopped with the file. */
    own: (options?: Omit<StartServerOptions, 'template'>) => Promise<ServerUnderTest>;
    /** Kills a server and starts it again on the same database, port and TOTP secret. */
    restart: (server: ServerUnderTest, options?: Omit<StartServerOptions, 'template'>) => Promise<ServerUnderTest>;
    /** A scripted client, closed with the file. */
    client: (server: ServerUnderTest, options?: { clientId?: string }) => Promise<ScriptedClient>;
    /** A headless client, stopped with the file. */
    headless: (server: ServerUnderTest, kind?: HeadlessClientKind) => Promise<HeadlessClient>;
};

export function scenarioServer(options: ScenarioServerOptions = {}): ScenarioServer {
    let world: Promise<ScenarioWorld> | null = null;
    let large: { path: string; remove: () => void } | null = null;
    let fakeRef: FakeVRChat | null = null;
    let templateRef: Template | null = null;
    const servers: ServerUnderTest[] = [];
    const clients: ScriptedClient[] = [];
    const headlessClients: HeadlessClient[] = [];

    const start = async (): Promise<ScenarioWorld> => {
        if (options.largeDatabase) {
            large = await largeDatabase();
        }
        fakeRef = await startFakeVRChat(options.fake);
        templateRef = await prepareTemplateDatabase(fakeRef, { database: large?.path });
        const server = await startServer({ template: templateRef, env: options.env, preloads: options.preloads });
        servers.push(server);
        return { fake: fakeRef, template: templateRef, server };
    };
    const get = () => (world ??= start());

    afterAll(async () => {
        await Promise.all(headlessClients.map((client) => client.stop().catch(() => {})));
        await Promise.all(clients.map((client) => client.close().catch(() => {})));
        const scratches = new Map<string, () => void>();
        for (const server of servers) {
            await server.stop();
            scratches.set(server.scratch.dir, server.scratch.remove);
        }
        for (const remove of scratches.values()) {
            remove();
        }
        templateRef?.scratch.remove();
        await fakeRef?.close();
        large?.remove();
    });

    return {
        get,
        async own(extra = {}) {
            const { template } = await get();
            const server = await startServer({
                template,
                env: { ...options.env, ...extra.env },
                preloads: extra.preloads ?? options.preloads,
                timeoutMs: extra.timeoutMs
            });
            servers.push(server);
            return server;
        },
        async restart(server, extra = {}) {
            const next = await restartServer(server, {
                env: { ...options.env, ...extra.env },
                preloads: extra.preloads ?? options.preloads,
                timeoutMs: extra.timeoutMs
            });
            servers.push(next);
            return next;
        },
        async client(server, clientOptions) {
            const client = await connect(server, clientOptions);
            clients.push(client);
            return client;
        },
        async headless(server, kind = 'web') {
            const client = await startHeadlessClient(server, { kind });
            headlessClients.push(client);
            return client;
        }
    };
}

/** The account's table, `usr…_feed_gps` for `feed_gps`. */
export function userTable(owner: { account: { id: string } }, name: string): string {
    return `${userPrefixOf(owner.account.id)}_${name}`;
}

/** Rows of a read-only query on the server's database file, which the server may hold open. */
export function queryDatabase(server: ServerUnderTest, sql: string, params: Record<string, unknown> = {}): any[] {
    const db = new DatabaseSync(server.scratch.databasePath, { readOnly: true });
    try {
        return db.prepare(sql).all(params as any) as any[];
    } finally {
        db.close();
    }
}

/**
 * Writes the avatar's history row as the server does when the user changes
 * avatar: a client may not call `addAvatarToHistory`, so a scenario that
 * needs the row writes it itself.
 */
export function seedAvatarHistory(server: ServerUnderTest, owner: { account: { id: string } }, avatarId: string) {
    const db = new DatabaseSync(server.scratch.databasePath);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare(
            `INSERT INTO ${userTable(owner, 'avatar_history')} (avatar_id, created_at, time) VALUES (?, ?, 0)
            ON CONFLICT(avatar_id) DO UPDATE SET created_at = excluded.created_at`
        ).run(avatarId, new Date().toJSON());
    } finally {
        db.close();
    }
}

/** Stores the bio the server last saw for a friend, unless it has one already. */
export function seedUserProfile(server: ServerUnderTest, owner: { account: { id: string } }, friend: FakeFriend) {
    const db = new DatabaseSync(server.scratch.databasePath);
    try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare(
            `INSERT OR IGNORE INTO ${userTable(owner, 'user_profile')} (user_id, bio, bio_links, updated_at)
            VALUES (?, ?, ?, ?)`
        ).run(friend.id, friend.bio, JSON.stringify(friend.bioLinks), new Date().toJSON());
    } finally {
        db.close();
    }
}

export function countRows(server: ServerUnderTest, sql: string, params: Record<string, unknown> = {}): number {
    const [row] = queryDatabase(server, `SELECT COUNT(*) AS n FROM (${sql})`, params);
    return Number(row.n);
}

/** Resolves once the server is signed in to the fake and its account's tables exist. */
export async function waitForSignedIn(client: ScriptedClient, timeoutMs = 120_000): Promise<void> {
    await waitFor(async () => {
        try {
            await client.rpc('db', 'getGpsTableSize');
            return true;
        } catch {
            return false;
        }
    }, timeoutMs);
}

/** A pipeline frame's wait for the server's handlers: frames carry no acknowledgement. */
export function settle(ms = 1_000): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Connects once the server's account is ready; until then the upgrade is refused with 503. */
export async function syncWhenReady(
    client: ScriptedClient,
    options: { epoch?: string; after?: number } = {}
): Promise<SyncStream> {
    let stream: SyncStream | null = null;
    await waitFor(async () => {
        try {
            stream = await client.sync(options);
            return true;
        } catch (err) {
            if (/refused: 503/.test(String(err))) {
                return false;
            }
            throw err;
        }
    }, 120_000);
    return stream;
}
