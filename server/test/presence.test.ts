/**
 * The presence feed (`src/presence.ts`) and its two API routes. The JSON in
 * `tests/fixtures/presence/` is also what the Home Assistant integration's
 * tests read, so the two sides agree on the shape.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApiKey, revokeApiKey } from '../src/api-keys.ts';
import { openDatabase } from '../src/db/database.ts';
import { createHttpServer } from '../src/http-server.ts';
import { createPresenceFeed, PRESENCE_DELAY_MS, type PresenceSources } from '../src/presence.ts';
import { openPresenceStream } from '../src/presence-stream.ts';

const fixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../tests/fixtures/presence/${name}.json`, import.meta.url), 'utf8'));

const inWorld = fixture('in-world');
const offline = fixture('offline');

const currentUser = (snapshot: any, location: string) => ({
    id: snapshot.user.id,
    displayName: snapshot.user.displayName,
    status: snapshot.user.status,
    statusDescription: snapshot.user.statusDescription,
    iconUrl: snapshot.user.profilePictureUrl ?? '',
    currentAvatar: snapshot.user.avatarId ?? '',
    currentAvatarImageUrl: snapshot.user.avatarImageUrl ?? '',
    currentAvatarThumbnailImageUrl: snapshot.user.avatarThumbnailUrl ?? '',
    $locationTag: location
});

const world = {
    name: inWorld.world.name,
    authorName: inWorld.world.author,
    description: inWorld.world.description,
    imageUrl: inWorld.world.imageUrl,
    thumbnailImageUrl: inWorld.world.thumbnailUrl,
    capacity: inWorld.world.capacity,
    recommendedCapacity: inWorld.world.recommendedCapacity,
    releaseStatus: inWorld.world.releaseStatus
};

describe('presence feed', () => {
    let user: any;
    let players: number | null;
    let sources: PresenceSources;

    beforeEach(() => {
        vi.useFakeTimers({ now: Date.parse(inWorld.since) });
        user = currentUser(inWorld, inWorld.instance.location);
        players = inWorld.instance.playerCount;
        sources = {
            currentUser: () => user,
            playersHere: () => players,
            fetchWorld: vi.fn(async () => world),
            fetchProfile: vi.fn(async () => ({ iconUrl: inWorld.user.profilePictureUrl })),
            fetchAvatar: async () => ({ name: inWorld.user.avatarName }),
            saveStatus: vi.fn(async (change) => Object.assign(user, change)),
            fetchInstance: vi.fn(async () => ({ userCount: 9 }))
        };
    });
    afterEach(() => vi.useRealTimers());

    const settle = () => vi.advanceTimersByTimeAsync(PRESENCE_DELAY_MS);

    it('describes the world and instance the account is in', async () => {
        const feed = createPresenceFeed(sources);
        feed.current();
        await settle();
        expect(feed.current()).toEqual(inWorld);
    });

    it('is offline outside a world, keeping the user', () => {
        user = currentUser(offline, 'offline');
        expect(createPresenceFeed(sources).current()).toEqual(offline);
    });

    it('has no user while signed out', () => {
        user = {};
        expect(createPresenceFeed(sources).current()).toMatchObject({ state: 'offline', user: null });
    });

    it('shows the picture chosen on the profile rather than the worn avatar', async () => {
        user.iconUrl = '';
        const feed = createPresenceFeed(sources);
        expect(feed.current().user.profilePictureUrl).toBe(inWorld.user.avatarImageUrl);
        await settle();
        expect(feed.current().user.profilePictureUrl).toBe(inWorld.user.profilePictureUrl);
        expect(sources.fetchProfile).toHaveBeenCalledTimes(1);
    });

    it('asks for the profile again after a move', async () => {
        const feed = createPresenceFeed(sources);
        feed.current();
        await settle();
        user.$locationTag = 'offline';
        feed.changed();
        await settle();
        expect(sources.fetchProfile).toHaveBeenCalledTimes(2);
    });

    it('passes a status change on once, and no more than ten a minute', async () => {
        const feed = createPresenceFeed(sources);
        expect(await feed.setStatus({ status: user.status })).toBe('unchanged');
        for (let i = 0; i < 10; i++) {
            expect(await feed.setStatus({ statusDescription: `text ${i}` })).toBe('saved');
        }
        expect(await feed.setStatus({ statusDescription: 'one more' })).toBe('limited');
        expect(sources.saveStatus).toHaveBeenCalledTimes(10);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await feed.setStatus({ statusDescription: 'one more' })).toBe('saved');
    });

    it('changes nothing while signed out', async () => {
        user = {};
        expect(await createPresenceFeed(sources).setStatus({ status: 'busy' })).toBe('signed_out');
        expect(sources.saveStatus).not.toHaveBeenCalled();
    });

    it('takes VRChat’s count when no game log says, and says so', async () => {
        players = null;
        const feed = createPresenceFeed(sources);
        expect(feed.current().instance).toMatchObject({ playerCount: null, playerCountSource: null });
        await settle();
        expect(feed.current().instance).toMatchObject({ playerCount: 9, playerCountSource: 'api' });
    });

    it('sends the current snapshot, then one message per burst of changes', async () => {
        const feed = createPresenceFeed(sources);
        const listener = vi.fn();
        feed.subscribe(listener);
        await settle();
        listener.mockClear();

        players = 18;
        feed.changed();
        players = 19;
        feed.changed();
        await settle();
        expect(listener).toHaveBeenCalledTimes(1);
        expect(listener.mock.calls[0][0].instance.playerCount).toBe(19);

        feed.changed();
        await settle();
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('keeps the last place while travelling, and looks a world up once per arrival', async () => {
        const feed = createPresenceFeed(sources);
        feed.current();
        await settle();
        user.$locationTag = 'traveling';
        expect(feed.current()).toEqual(inWorld);
        user.$locationTag = inWorld.instance.location;
        feed.current();
        expect(sources.fetchWorld).toHaveBeenCalledTimes(1);
    });

    it('keeps reporting the ids when VRChat cannot be asked', async () => {
        sources.fetchWorld = async () => {
            throw new Error('gone');
        };
        const feed = createPresenceFeed(sources);
        feed.current();
        await settle();
        expect(feed.current().world).toMatchObject({ id: inWorld.world.id, name: null, capacity: null });
    });

    it('drops an answer that arrives after the account moved on', async () => {
        let answer: (value: unknown) => void;
        sources.fetchWorld = () => new Promise((resolve) => (answer = resolve));
        const feed = createPresenceFeed(sources);
        feed.current();
        await vi.advanceTimersByTimeAsync(0);
        const stale = answer;
        user.$locationTag = 'wrld_00000000-0000-4000-8000-000000000009:1';
        feed.current();
        stale(world);
        await settle();
        expect(feed.current().world.name).toBeNull();
    });

    it('says nothing after stop', async () => {
        const feed = createPresenceFeed(sources);
        const listener = vi.fn();
        feed.subscribe(listener);
        feed.stop();
        players = 1;
        feed.changed();
        await settle();
        expect(listener).toHaveBeenCalledTimes(1);
    });
});

describe('presence API', () => {
    let dir: string, handle: any, server: any, origin: string, closeSockets: (force?: boolean) => void;
    let user: any = currentUser(offline, 'offline');
    let ready = true;
    const feed = createPresenceFeed({
        currentUser: () => user,
        playersHere: () => null,
        fetchWorld: async () => world,
        fetchProfile: async () => null,
        fetchAvatar: async () => ({ name: inWorld.user.avatarName }),
        saveStatus: async (change) => {
            if (change.statusDescription === 'refused') {
                throw new Error('VRChat said no');
            }
            user = { ...user, ...change };
        },
        fetchInstance: async () => ({ userCount: 1 }),
        delayMs: 1
    });

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-presence-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        ({ server, closeSockets } = await createHttpServer(handle, {
            apiEnabled: true,
            getPresence: () => (ready ? feed : null)
        }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(async () => {
        feed.stop();
        closeSockets(true);
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    const mint = async (scopes = ['presence:read']) => createApiKey(handle, { name: 'test', scopes });
    const get = (route: string, key: string) =>
        fetch(`${origin}${route}`, { headers: { Authorization: `Bearer ${key}` } });

    afterEach(() => {
        user = currentUser(offline, 'offline');
    });

    const put = (key: string, body: unknown) =>
        fetch(`${origin}/api/v1/presence/status`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });

    it('changes the status only with status:write', async () => {
        expect((await put((await mint()).key, { status: 'busy' })).status).toBe(403);
        const { key } = await mint(['status:write']);
        const response = await put(key, { status: 'busy' });
        expect(await response.json()).toEqual({ ok: true, changed: true });
        expect(user.status).toBe('busy');
    });

    it.each([[{}], [{ status: 'offline' }], [{ statusDescription: 'x'.repeat(33) }], [{ bio: 'no' }], [['busy']]])(
        'refuses %j',
        async (body) => {
            expect((await put((await mint(['status:write'])).key, body)).status).toBe(400);
        }
    );

    it('says when VRChat refused the change', async () => {
        expect((await put((await mint(['status:write'])).key, { statusDescription: 'refused' })).status).toBe(502);
    });

    /** The stream's `data:` payloads, one per call; null once it ends. */
    function events(response: Response) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        return async function next(): Promise<any> {
            for (;;) {
                const end = buffer.indexOf('\n\n');
                if (end >= 0) {
                    const block = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    if (block.startsWith('data: ')) {
                        return JSON.parse(block.slice(6));
                    }
                    continue;
                }
                const { done, value } = await reader.read();
                if (done) {
                    return null;
                }
                buffer += decoder.decode(value, { stream: true });
            }
        };
    }

    /** Reads past whatever was still on its way, to the end of the stream. */
    async function drain(next: () => Promise<any>): Promise<null> {
        while ((await next()) !== null) {
            // Nothing to check in it.
        }
        return null;
    }

    it('answers the current presence', async () => {
        const { key } = await mint();
        const response = await get('/api/v1/presence', key);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ ok: true, presence: offline });
    });

    it('needs the presence scope', async () => {
        const { key } = await mint(['profile:read']);
        expect((await get('/api/v1/presence', key)).status).toBe(403);
        expect((await get('/api/v1/presence/stream', key)).status).toBe(403);
    });

    it('answers 503 until the stores have loaded', async () => {
        const { key } = await mint();
        ready = false;
        try {
            expect((await get('/api/v1/presence', key)).status).toBe(503);
            expect((await get('/api/v1/presence/stream', key)).status).toBe(503);
        } finally {
            ready = true;
        }
    });

    it('streams the current presence and then changes, until the key is revoked', async () => {
        const { key, record } = await mint();
        const response = await get('/api/v1/presence/stream', key);
        expect(response.headers.get('content-type')).toContain('text/event-stream');
        const next = events(response);
        expect(await next()).toEqual(offline);

        user = currentUser(inWorld, inWorld.instance.location);
        feed.changed();
        expect(await next()).toMatchObject({ state: 'in_world', instance: { id: '12345' } });

        await revokeApiKey(handle, record.id);
        await expect(drain(next)).resolves.toBeNull();
        user = currentUser(offline, 'offline');
    });

    it('ends open streams when the server stops', async () => {
        const { key } = await mint();
        const next = events(await get('/api/v1/presence/stream', key));
        await next();
        closeSockets();
        await expect(drain(next)).resolves.toBeNull();
    });
});

describe('presence stream', () => {
    afterEach(() => vi.useRealTimers());

    it('keeps the connection alive, and ends once the key expires', () => {
        vi.useFakeTimers({ now: 0 });
        const written: string[] = [];
        const res: any = {
            writeHead: vi.fn(),
            write: (chunk: string) => written.push(chunk),
            end: vi.fn(),
            on: vi.fn()
        };
        const feed = createPresenceFeed({
            currentUser: () => null,
            playersHere: () => null,
            fetchWorld: async () => null,
            fetchProfile: async () => null,
            fetchAvatar: async () => ({ name: inWorld.user.avatarName }),
            saveStatus: async () => null,
            fetchInstance: async () => null
        });
        openPresenceStream(
            res,
            feed,
            { id: 'aaaaaaaa', expiresAt: new Date(1500).toISOString() },
            { heartbeatMs: 1000 }
        );
        vi.advanceTimersByTime(1000);
        expect(written.at(-1)).toBe(':\n\n');
        expect(res.end).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(res.end).toHaveBeenCalledTimes(1);
    });
});
