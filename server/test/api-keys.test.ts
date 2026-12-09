/**
 * API keys (`src/api-keys.ts`) and the `/api/v1/*` read-only surface
 * (`src/public-api.ts`), end to end over a real listening server.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../src/db/database.ts';
import { createSession, setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { generateTotpSecret } from '../src/totp.ts';

// The time-together routes read through `handle.sql`, so run them on both kinds of connection.
describe.each(['direct', 'worker'] as const)('API keys, %s connection', (connection) => {
    let dir, handle, server, origin, session;
    const user = {
        id: 'usr_me',
        displayName: 'Me',
        currentAvatarImageUrl: 'https://img/full.png',
        currentAvatarThumbnailImageUrl: 'https://img/thumb.png'
    };

    const call = (p: string, { key, method = 'GET', body }: { key?: string; method?: string; body?: any } = {}) =>
        fetch(`${origin}${p}`, {
            method,
            headers: {
                ...(key ? { Authorization: `Bearer ${key}` } : {}),
                'Content-Type': 'application/json'
            },
            body: body ? JSON.stringify(body) : undefined
        }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const mint = (scopes, extra = {}) =>
        call('/api/keys', {
            key: session,
            method: 'POST',
            body: { name: 'test', scopes, ...extra }
        });

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-apikeys-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true,
            connection
        });
        await handle.configRepository.init();
        await setServerTotp(handle, generateTotpSecret());
        await handle.database.initTables();
        session = await createSession(handle);
        // Relative to now so the 90-day window is exercised deterministically.
        const now = Date.now(); // pinned: per-row Date.now() skews durations by 1ms
        const t = (daysAgo, minutes = 0) => new Date(now - daysAgo * 864e5 + minutes * 6e4).toISOString();
        const ms = (m) => m * 6e4;
        const leave = (userId, name, loc, end, minutes) =>
            `('${end}','OnPlayerLeft','${name}','${loc}','${userId}',${ms(minutes)})`;
        await handle.sql.ExecuteNonQuery(
            `INSERT INTO gamelog_location (created_at, location, world_id, world_name, time, group_name) VALUES
             ('${t(2)}','wrld_a:1','wrld_a','A',${ms(60)},''),
             ('${t(1)}','wrld_a:2','wrld_a','A',${ms(30)},''),
             ('${t(3)}','wrld_a:4','wrld_a','A',${ms(20)},''),
             ('${t(200)}','wrld_a:3','wrld_a','A',${ms(30)},'')`
        );
        // wrld_a:1 — Alice 1-on-1 for 20min, then Bob joins; both stay.
        // wrld_a:2 — Alice and Bob together the whole 30min.
        // wrld_a:3 — 200 days ago, outside the window.
        await handle.sql.ExecuteNonQuery(
            `INSERT INTO gamelog_join_leave (created_at, type, display_name, location, user_id, time) VALUES
             ${[
                 leave('usr_00000000-0000-0000-0000-00000000000a', 'Alice', 'wrld_a:1', t(2, 50), 50),
                 leave('usr_00000000-0000-0000-0000-00000000000b', 'Bob', 'wrld_a:1', t(2, 40), 20),
                 leave('usr_00000000-0000-0000-0000-00000000000a', 'Alice', 'wrld_a:2', t(1, 30), 30),
                 leave('usr_00000000-0000-0000-0000-00000000000b', 'Bob', 'wrld_a:2', t(1, 30), 30),
                 leave('usr_00000000-0000-0000-0000-00000000000a', 'Alice', 'wrld_a:4', t(3, 20), 20),
                 leave('usr_00000000-0000-0000-0000-00000000000a', 'Alice', 'wrld_a:3', t(200, 30), 30),
                 leave('usr_me', 'Me', 'wrld_a:1', t(2, 60), 60)
             ].join(',')}`
        );
        ({ server } = await createHttpServer(handle, {
            apiEnabled: true,
            getCurrentUser: () => user,
            getNote: (id) => (id === 'usr_f1' ? 'met at a meetup' : undefined),
            getFriends: () => [
                { id: 'usr_f3', state: 'offline', name: 'zed', ref: undefined },
                {
                    id: 'usr_f1',
                    state: 'online',
                    name: 'carol',
                    ref: {
                        id: 'usr_f1',
                        displayName: 'Carol',
                        status: 'join me',
                        statusDescription: 'private text',
                        location: 'wrld_secret:123',
                        currentAvatarImageUrl: 'https://img/c.png',
                        currentAvatarThumbnailImageUrl: 'https://img/ct.png'
                    }
                },
                { id: 'usr_f2', state: 'active', name: 'bob', ref: { id: 'usr_f2', displayName: 'bob' } }
            ],
            getCachedUser: (id) =>
                id === 'usr_00000000-0000-0000-0000-00000000000a'
                    ? {
                          id,
                          displayName: 'Alice',
                          currentAvatarImageUrl: 'https://img/a.png',
                          currentAvatarThumbnailImageUrl: 'https://img/at.png'
                      }
                    : null
        }));
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    });

    afterAll(async () => {
        await new Promise((r) => server.close(r));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('requires a session to manage keys, and a key never counts as one', async () => {
        expect((await call('/api/keys')).status).toBe(401);
        const { body } = await mint(['profile:read']);
        expect((await call('/api/keys', { key: body.key })).status).toBe(401);
    });

    it('rejects unknown scopes and empty scope lists', async () => {
        expect((await mint(['nope'])).status).toBe(400);
        expect((await mint([])).status).toBe(400);
    });

    it('serves the profile with profile:read and only stores a hash', async () => {
        const { body } = await mint(['profile:read']);
        const me = await call('/api/v1/me', { key: body.key });
        expect(me.status).toBe(200);
        expect(me.body.user).toMatchObject({
            id: 'usr_me',
            displayName: 'Me',
            profilePictureUrl: 'https://img/full.png'
        });
        const stored = await handle.configRepository.getString('VRCX_ServerApiKeys', '');
        expect(stored).not.toContain(body.key.split('_').slice(2).join('_'));
        const listed = await call('/api/keys', { key: session });
        expect(JSON.stringify(listed.body)).not.toContain('hash');
    });

    it('enforces scopes and rejects bad credentials', async () => {
        const { body } = await mint(['profile:read']);
        expect((await call('/api/v1/time-together', { key: body.key })).status).toBe(403);
        expect((await call('/api/v1/me')).status).toBe(401);
        expect((await call('/api/v1/me', { key: body.key.slice(0, -1) + 'x' })).status).toBe(401);
        expect((await call('/api/v1/me', { key: body.key, method: 'POST' })).status).toBe(405);
    });

    it('reports co-presence intervals with other-player counts, windowed to 90 days', async () => {
        const { body } = await mint(['playtime:read']);
        const A = 'usr_00000000-0000-0000-0000-00000000000a';
        const list = await call('/api/v1/time-together', { key: body.key });
        expect(list.status).toBe(200);
        // the 200-day-old stay and the local user are absent
        const rows = list.body.results.map((r) => `${r.userId.slice(-1)}:${r.durationMs / 6e4}:${r.otherPlayerCount}`);
        expect([...rows].toSorted((a, b) => a.localeCompare(b))).toEqual([
            'a:20:0',
            'a:30:1',
            'a:50:1',
            'b:20:1',
            'b:30:1'
        ]);
        // newest first, with real timestamps
        const starts = list.body.results.map((r) => r.start);
        expect(starts).toEqual([...starts].toSorted((a, b) => b.localeCompare(a)));
        expect(list.body.results[0].end > list.body.results[0].start).toBe(true);
        expect(list.body.total).toBe(5);
        expect(list.body.results[0]).toHaveProperty('start');
        expect(list.body.results[0]).toHaveProperty('end');
        expect(JSON.stringify(list.body)).not.toContain('Alice');

        const onlyA = await call(`/api/v1/time-together/${A}`, { key: body.key });
        expect(onlyA.body.results.every((r) => r.userId === A)).toBe(true);
        expect(onlyA.body.results).toHaveLength(3);

        const oneOnOne = await call('/api/v1/time-together?maxOthers=0', { key: body.key });
        expect(oneOnOne.body.results.map((r) => r.durationMs / 6e4)).toEqual([20]);

        const page = await call('/api/v1/time-together?limit=1&offset=1', { key: body.key });
        expect(page.body.results).toHaveLength(1);
        expect(page.body.total).toBe(5);

        const wide = await call('/api/v1/time-together?days=9999', { key: body.key });
        expect(wide.body.total).toBe(5); // days is capped at 90
    });

    it('reports co-presence for several users from one POST, grouped by user', async () => {
        const { body } = await mint(['playtime:read']);
        const A = 'usr_00000000-0000-0000-0000-00000000000a';
        const B = 'usr_00000000-0000-0000-0000-00000000000b';
        const NEVER_MET = 'usr_00000000-0000-0000-0000-0000000000ee';
        const post = (b, key = body.key) => call('/api/v1/time-together', { key, method: 'POST', body: b });

        const all = await post({ ids: [A, B, NEVER_MET, A] });
        expect(all.status).toBe(200);
        expect(Object.keys(all.body.users)).toEqual([A, B, NEVER_MET]);
        expect(all.body.users[A].total).toBe(3);
        expect(all.body.users[B].total).toBe(2);
        expect(all.body.users[NEVER_MET]).toEqual({ total: 0, results: [] });
        expect(all.body.users[A].results.every((r) => r.userId === A)).toBe(true);
        // identical to the single-user GET
        const single = await call(`/api/v1/time-together/${A}`, { key: body.key });
        expect(all.body.users[A].results).toEqual(single.body.results);

        const oneOnOne = await post({ ids: [A, B], maxOthers: 0 });
        expect(oneOnOne.body.users[A].total).toBe(1);
        expect(oneOnOne.body.users[B].total).toBe(0);

        const paged = await post({ ids: [A, B], limit: 1, offset: 1 });
        expect(paged.body.users[A]).toMatchObject({ total: 3, results: [expect.any(Object)] });
        expect(paged.body.users[B].results).toHaveLength(1);

        expect((await post({})).status).toBe(400);
        expect((await post({ ids: [] })).status).toBe(400);
        expect((await post({ ids: [A, 'nope'] })).status).toBe(400);
        const tooMany = Array.from(
            { length: 51 },
            (_, i) => `usr_00000000-0000-0000-0000-${String(i).padStart(12, '0')}`
        );
        expect((await post({ ids: tooMany })).status).toBe(400);
        expect((await post({ ids: [A] }, (await mint(['users:read'])).body.key)).status).toBe(403);
        expect((await post({ ids: [A] }, null)).status).toBe(401);
    });

    it('looks up cached users by id, sharing nothing else', async () => {
        const { body } = await mint(['users:read']);
        const one = await call('/api/v1/users/usr_00000000-0000-0000-0000-00000000000a', { key: body.key });
        expect(one.body.user).toMatchObject({ displayName: 'Alice', profilePictureUrl: 'https://img/a.png' });
        expect(Object.keys(one.body.user).toSorted()).toEqual([
            'avatarThumbnailUrl',
            'discordId',
            'displayName',
            'id',
            'profilePictureUrl'
        ]);
        expect((await call('/api/v1/users/usr_00000000-0000-0000-0000-0000000000ff', { key: body.key })).status).toBe(
            404
        );
        const many = await call('/api/v1/users?ids=usr_00000000-0000-0000-0000-00000000000a,usr_x', { key: body.key });
        expect(Object.keys(many.body.users)).toEqual(['usr_00000000-0000-0000-0000-00000000000a']);
        expect(many.body.missing).toEqual(['usr_x']);
        expect((await call('/api/v1/users', { key: body.key })).status).toBe(400);
        expect(
            (
                await call('/api/v1/users/usr_00000000-0000-0000-0000-00000000000a', {
                    key: (await mint(['playtime:read'])).body.key
                })
            ).status
        ).toBe(403);
    });

    it('POST /users with a notes:read key returns notes (regression: 500 report)', async () => {
        const { body } = await mint(['users:read', 'notes:read']);
        const A = 'usr_00000000-0000-0000-0000-00000000000a';
        const ids = [A, 'usr_f1', 'usr_00000000-0000-0000-0000-0000000000ff'];
        const res = await call('/api/v1/users', { key: body.key, method: 'POST', body: { ids } });
        expect(res.status).toBe(200);
        expect(res.body.users[A]).toHaveProperty('note', null);
        const get = await call(`/api/v1/users?ids=${ids.join(',')}`, { key: body.key });
        expect(get.status).toBe(200);
    });

    it('looks up several cached users from a POST body, like the GET list', async () => {
        const { body } = await mint(['users:read']);
        const A = 'usr_00000000-0000-0000-0000-00000000000a';
        const post = (b, key = body.key) => call('/api/v1/users', { key, method: 'POST', body: b });

        const many = await post({ ids: [A, 'usr_00000000-0000-0000-0000-0000000000ff', A] });
        expect(many.status).toBe(200);
        expect(Object.keys(many.body.users)).toEqual([A]);
        expect(many.body.users[A]).toMatchObject({ displayName: 'Alice' });
        expect(many.body.missing).toEqual(['usr_00000000-0000-0000-0000-0000000000ff']);

        expect((await post({})).status).toBe(400);
        expect((await post({ ids: [] })).status).toBe(400);
        expect((await post({ ids: A })).status).toBe(400);
        expect((await post({ ids: [A, 5] })).status).toBe(400);
        expect((await post({ ids: [A, 'not-a-user'] })).status).toBe(400);
        const tooMany = Array.from(
            { length: 51 },
            (_, i) => `usr_00000000-0000-0000-0000-${String(i).padStart(12, '0')}`
        );
        expect((await post({ ids: tooMany })).status).toBe(400);

        expect((await post({ ids: [A] }, (await mint(['playtime:read'])).body.key)).status).toBe(403);
        expect((await post({ ids: [A] }, null)).status).toBe(401);
        // POST exists only where declared; the single-user route stays GET-only
        expect((await call(`/api/v1/users/${A}`, { key: body.key, method: 'POST', body: {} })).status).toBe(405);
        expect((await call('/api/v1/users', { key: body.key, method: 'DELETE' })).status).toBe(405);
    });

    it('adds notes only for keys with notes:read', async () => {
        const plain = await mint(['friends:read']);
        const plainList = await call('/api/v1/friends', { key: plain.body.key });
        expect(plainList.body.results.every((f) => !('note' in f))).toBe(true);

        const withNotes = await mint(['friends:read', 'notes:read']);
        const list = await call('/api/v1/friends', { key: withNotes.body.key });
        expect(list.body.results.find((f) => f.id === 'usr_f1').note).toBe('met at a meetup');
        expect(list.body.results.find((f) => f.id === 'usr_f3').note).toBeNull();

        // notes:read alone unlocks no route
        const only = await mint(['notes:read']);
        expect((await call('/api/v1/friends', { key: only.body.key })).status).toBe(403);
    });

    it('lists friends with friends:read, sharing only the allowlisted fields', async () => {
        const { body } = await mint(['friends:read']);
        const list = await call('/api/v1/friends', { key: body.key });
        expect(list.status).toBe(200);
        expect(list.body.total).toBe(3);
        // sorted by name, case-insensitively; a friend that isn't cached falls back to the friend store's name
        expect(list.body.results.map((f) => f.displayName)).toEqual(['bob', 'Carol', 'zed']);
        const carol = list.body.results[1];
        expect(carol).toEqual({
            id: 'usr_f1',
            displayName: 'Carol',
            state: 'online',
            status: 'join me',
            profilePictureUrl: 'https://img/c.png',
            avatarThumbnailUrl: 'https://img/ct.png',
            discordId: null
        });
        expect(JSON.stringify(list.body)).not.toMatch(/private text|wrld_secret/);
        expect(list.body.results[2]).toMatchObject({ id: 'usr_f3', state: 'offline', profilePictureUrl: '' });

        const online = await call('/api/v1/friends?state=online,active', { key: body.key });
        expect(online.body.results.map((f) => f.id)).toEqual(['usr_f2', 'usr_f1']);
        expect(online.body.total).toBe(2);
        const page = await call('/api/v1/friends?limit=1&offset=1', { key: body.key });
        expect(page.body.results.map((f) => f.id)).toEqual(['usr_f1']);
        expect(page.body.total).toBe(3);

        expect((await call('/api/v1/friends?state=nope', { key: body.key })).status).toBe(400);
        expect((await call('/api/v1/friends', { key: (await mint(['users:read'])).body.key })).status).toBe(403);
        expect((await call('/api/v1/friends')).status).toBe(401);
        expect((await call('/api/v1/friends', { key: body.key, method: 'POST', body: {} })).status).toBe(405);
    });

    it('serves the key-management page with a CSP pinned to its exact script', async () => {
        const response = await fetch(`${origin}/admin/api-keys`);
        expect(response.status).toBe(200);
        const html = await response.text();
        const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
        // legible on every theme: opaque dropdown options and a themeable accent text colour,
        // fed by the host's palette (a transparent embedded --bg made options white-on-white)
        expect(html).toMatch(/select option \{[^}]*background: var\(--surface\)/);
        expect(html).toMatch(/button\.primary \{[^}]*color: var\(--accent-fg\)/);
        expect(script).toContain("['surface', '--surface']");
        expect(script).toContain("['accentfg', '--accent-fg']");
        const hash = (await import('node:crypto')).createHash('sha256').update(script).digest('base64');
        const csp = response.headers.get('content-security-policy');
        expect(csp).toContain(`script-src 'sha256-${hash}'`);
        expect(csp).not.toMatch(/script-src[^;]*unsafe/);
        expect(csp).toContain("frame-ancestors 'self'");
        expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
        // data-bearing calls are session-gated, not the page itself
        expect((await call('/api/keys')).status).toBe(401);
    });

    it('serves the generated OpenAPI spec without a key', async () => {
        const spec = await call('/api/v1/openapi.json');
        expect(spec.status).toBe(200);
        expect(spec.body.openapi).toBe('3.1.0');
        expect(Object.keys(spec.body.paths)).toContain('/api/v1/me');
    });

    it('revokes immediately and honours expiry', async () => {
        const { body } = await mint(['profile:read']);
        expect((await call('/api/v1/me', { key: body.key })).status).toBe(200);
        expect((await call(`/api/keys/${body.record.id}`, { key: session, method: 'DELETE' })).status).toBe(200);
        expect((await call('/api/v1/me', { key: body.key })).status).toBe(401);
        expect((await mint(['profile:read'], { expiresAt: '2001-01-01' })).status).toBe(400);
    });
});

describe('public-only listener', () => {
    it('serves /api/v1 and nothing else', async () => {
        const { createPublicApiServer } = await import('../src/public-api.ts');
        const { createApiKey } = await import('../src/api-keys.ts');
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-pubapi-'));
        const handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
        const { key } = await createApiKey(handle, { name: 'k', scopes: ['profile:read'] });
        const server = createPublicApiServer(handle, {
            apiEnabled: true,
            getCurrentUser: () => ({ id: 'usr_x', displayName: 'X' })
        });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const o = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        try {
            expect((await fetch(`${o}/api/v1/me`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(200);
            expect((await fetch(`${o}/api/keys`)).status).toBe(404);
            expect((await fetch(`${o}/admin/api-keys`)).status).toBe(404);
            expect((await fetch(`${o}/api/rpc`, { method: 'POST' })).status).toBe(404);
            expect((await fetch(`${o}/`)).status).toBe(404);
        } finally {
            await new Promise((r) => server.close(r));
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('public-only listener failures', () => {
    it('logs a response that cannot be written and closes the connection', async () => {
        const { createPublicApiServer } = await import('../src/public-api.ts');
        const { createApiKey } = await import('../src/api-keys.ts');
        const { log } = await import('../src/log.ts');
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-pubapi-fail-'));
        const handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        const { key } = await createApiKey(handle, { name: 'k', scopes: ['profile:read'] });
        // JSON.stringify throws on a BigInt, after the route has answered.
        const server = createPublicApiServer(handle, {
            apiEnabled: true,
            getCurrentUser: () => ({ id: 'usr_x', displayName: 1n })
        });
        const errorLog = vi.spyOn(log, 'error').mockImplementation(() => {});
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const o = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        try {
            await expect(fetch(`${o}/api/v1/me`, { headers: { Authorization: `Bearer ${key}` } })).rejects.toThrow(
                /fetch failed/
            );
            expect(errorLog).toHaveBeenCalledWith('Public API response failed', expect.any(Object));
        } finally {
            errorLog.mockRestore();
            await new Promise((r) => server.close(r));
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('opt-in', () => {
    it('is off and 404s everywhere unless apiEnabled is set', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-apioff-'));
        const handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        await setServerTotp(handle, generateTotpSecret());
        const { server } = await createHttpServer(handle, { getCurrentUser: () => ({ id: 'usr_x' }) });
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
        const o = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        const session = await createSession(handle);
        try {
            expect((await fetch(`${o}/api/v1/me`)).status).toBe(404);
            expect((await fetch(`${o}/api/keys`, { headers: { Authorization: `Bearer ${session}` } })).status).toBe(
                404
            );
            // Falls through like any unknown path (the SPA shell if a web
            // client is built, else 404); never the key-management page.
            const page = await fetch(`${o}/admin/api-keys`);
            expect(page.headers.get('content-security-policy')).toBeNull();
            expect(await page.text()).not.toContain('id="create"');
        } finally {
            await new Promise((r) => server.close(r));
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('apikeys RPC target', () => {
    it('manages keys over a session RPC only when the API is enabled', async () => {
        const { dispatchRpc } = await import('../src/rpc.ts');
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-apirpc-'));
        const handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        try {
            const off = await dispatchRpc(handle, { target: 'apikeys', method: 'list', args: [] });
            expect(off.ok).toBe(false);
            const on = { apiEnabled: true };
            const created = await dispatchRpc(
                handle,
                { target: 'apikeys', method: 'create', args: [{ name: 'n', scopes: ['profile:read'] }] },
                on
            );
            expect(created.result.key).toMatch(/^vrcx_/);
            const listed = await dispatchRpc(handle, { target: 'apikeys', method: 'list', args: [] }, on);
            expect(listed.result.keys).toHaveLength(1);
            expect(Object.keys(listed.result.scopes)).toContain('users:read');
            expect(
                (
                    await dispatchRpc(
                        handle,
                        { target: 'apikeys', method: 'create', args: [{ name: 'n', scopes: ['x'] }] },
                        on
                    )
                ).ok
            ).toBe(false);
            expect(
                (
                    await dispatchRpc(
                        handle,
                        { target: 'apikeys', method: 'revoke', args: [created.result.record.id] },
                        on
                    )
                ).result
            ).toBe(true);
        } finally {
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
