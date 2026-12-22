/**
 * The cookie jar persists in Dotnet/WebApi.cs's exact on-disk format so the
 * same VRCX.sqlite3 stays readable by the desktop app. These tests pin that
 * format; if they fail after an upstream merge, check WebApi.cs first.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { CookieStore } from '../src/cookies.ts';
import { SQLiteShim } from '../src/db/connection.ts';
import { Gateway } from '../src/db/gateway.ts';
import { startWriterWorker } from '../src/db/writer-client.ts';
import { log } from '../src/log.ts';
import { asText } from '../../shared/protocol/text.ts';

function decode(blob: string): any[] {
    return JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
}

describe('CookieStore', () => {
    it('serialises to base64 of a System.Net.Cookie array', () => {
        const store = new CookieStore();
        store.store(
            ['auth=token123; Path=/; Domain=.vrchat.cloud; Secure; HttpOnly'],
            'https://api.vrchat.cloud/api/1/auth/user'
        );

        const decoded = decode(store.serialize());

        expect(decoded).toHaveLength(1);
        expect(decoded[0]).toMatchObject({
            Name: 'auth',
            Value: 'token123',
            Domain: '.vrchat.cloud',
            Path: '/',
            Secure: true,
            HttpOnly: true,
            Version: 0
        });
    });

    it('flattens expiry to DateTime.MaxValue so session cookies survive restarts', () => {
        // Dotnet/WebApi.cs:204 does this deliberately; without it, a restart
        // loses the login.
        const store = new CookieStore();
        store.store(['session=abc; Path=/'], 'https://api.vrchat.cloud/');

        expect(decode(store.serialize())[0].Expires).toBe('9999-12-31T23:59:59.9999999');
    });

    it('marks host-only cookies without a leading dot', () => {
        const store = new CookieStore();
        store.store(['a=1; Path=/'], 'https://api.vrchat.cloud/');
        expect(decode(store.serialize())[0].Domain).toBe('api.vrchat.cloud');
    });

    it('round-trips its own blob', () => {
        const source = new CookieStore();
        source.store(['auth=token123; Path=/; Domain=.vrchat.cloud; Secure'], 'https://api.vrchat.cloud/api/1');
        const blob = source.serialize();

        const target = new CookieStore();
        target.deserialize(blob);

        expect(target.headerFor('https://api.vrchat.cloud/api/1')).toBe('auth=token123');
    });

    it('reads a blob produced by the .NET desktop app', () => {
        // Shape taken from System.Text.Json's serialisation of List<Cookie>.
        const dotnetBlob = Buffer.from(
            JSON.stringify([
                {
                    Comment: '',
                    CommentUri: null,
                    HttpOnly: true,
                    Discard: false,
                    Domain: '.vrchat.cloud',
                    Expired: false,
                    Expires: '9999-12-31T23:59:59.9999999',
                    Name: 'auth',
                    Path: '/',
                    Port: '',
                    Secure: true,
                    TimeStamp: '2026-01-01T00:00:00',
                    Value: 'from-dotnet',
                    Version: 0
                }
            ]),
            'utf8'
        ).toString('base64');

        const store = new CookieStore();
        store.deserialize(dotnetBlob);

        expect(store.headerFor('https://api.vrchat.cloud/api/1')).toBe('auth=from-dotnet');
    });

    it('survives a corrupt blob instead of refusing to start', () => {
        const store = new CookieStore();
        expect(() => store.deserialize('not base64 at all!!')).not.toThrow();
    });

    it.each([
        ['an IPv4 address', 'http://127.0.0.1:5000/api/1/auth/user'],
        ['an IPv6 address', 'http://[::1]:5000/api/1/auth/user'],
        ['a host name', 'http://localhost:5000/api/1/auth/user'],
        ['a public host', 'https://api.vrchat.cloud/api/1/auth/user']
    ])('keeps a host-only cookie set by %s through a save and reload', async (_kind, url) => {
        const sqlite = new SQLiteShim().open(':memory:');
        try {
            const store = await new CookieStore().attach(sqlite);
            store.store(['auth=kept; Path=/; HttpOnly'], url);
            expect(store.headerFor(url)).toBe('auth=kept');
            await store.save();

            const reloaded = await (await new CookieStore().attach(sqlite)).load();
            expect(reloaded.headerFor(url)).toBe('auth=kept');
            expect(reloaded.jar.serializeSync().cookies[0]).toMatchObject({ hostOnly: true, httpOnly: true });
            // Host-only stays host-only: no other host gets it.
            expect(reloaded.headerFor('http://example.com/')).toBe('');
        } finally {
            sqlite.close();
        }
    });

    it('persists through the cookies table and reloads', async () => {
        const sqlite = new SQLiteShim().open(':memory:');
        try {
            const store = await new CookieStore().attach(sqlite);
            store.store(['auth=persisted; Path=/; Domain=.vrchat.cloud'], 'https://api.vrchat.cloud/');
            await store.save();

            // The `cookies` table is created by the C# side, not by the JS
            // migration layer, so the store has to create it itself.
            const rows = sqlite.Execute('SELECT `key`, `value` FROM `cookies`');
            expect(rows).toHaveLength(1);
            expect(rows[0][0]).toBe('default');

            const reloaded = await (await new CookieStore().attach(sqlite)).load();
            expect(reloaded.headerFor('https://api.vrchat.cloud/')).toBe('auth=persisted');
            expect(reloaded.isDirty).toBe(false);
        } finally {
            sqlite.close();
        }
    });

    it('clearing empties the jar and the stored row', async () => {
        const sqlite = new SQLiteShim().open(':memory:');
        try {
            const store = await new CookieStore().attach(sqlite);
            store.store(['auth=gone; Path=/'], 'https://api.vrchat.cloud/');
            await store.save();
            await store.clear();

            expect(store.headerFor('https://api.vrchat.cloud/')).toBe('');
            expect(decode(String(sqlite.Execute('SELECT `value` FROM `cookies`')[0][0]))).toEqual([]);
        } finally {
            sqlite.close();
        }
    });

    it('writes again when a cookie is set while a save is in flight', async () => {
        const dir = mkdtempSync(path.join(tmpdir(), 'vrcx-cookies-'));
        const writer = await startWriterWorker(path.join(dir, 'VRCX.sqlite3'), {
            fence: new Int32Array(new SharedArrayBuffer(4))
        });
        const gateway = new Gateway(writer, { monitor: false });
        // The gateway, with the first cookie write held once it has its value.
        const written: string[] = [];
        let releaseFirst: () => void = () => {};
        const held = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const sql = {
            Execute: (statement: string, args?: Record<string, unknown>) => gateway.Execute(statement, args),
            ExecuteJson: (statement: string, args?: Record<string, unknown>) => gateway.ExecuteJson(statement, args),
            ExecuteInsert: (statement: string, args?: Record<string, unknown>) =>
                gateway.ExecuteInsert(statement, args),
            ExecuteNonQuery: async (statement: string, args?: Record<string, unknown>) => {
                if (statement.startsWith('INSERT')) {
                    written.push(asText(args['@value']));
                    if (written.length === 1) {
                        await held;
                    }
                }
                return gateway.ExecuteNonQuery(statement, args);
            }
        };
        try {
            const store = await new CookieStore().attach(sql);
            store.store(['auth=first; Path=/'], 'https://api.vrchat.cloud/');
            const saving = store.save();
            await vi.waitUntil(() => written.length === 1);
            // The first write has its copy of the jar; this cookie is not in it.
            store.store(['twoFactorAuth=second; Path=/'], 'https://api.vrchat.cloud/');
            releaseFirst();
            await saving;
            expect(decode(written[0]).map((cookie) => cookie.Name)).toEqual(['auth']);
            expect(store.isDirty).toBe(false);

            const reloaded = await (await new CookieStore().attach(gateway)).load();
            expect(reloaded.headerFor('https://api.vrchat.cloud/')).toBe('auth=first; twoFactorAuth=second');
        } finally {
            await gateway.close();
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('never lets an older save land after a newer one', async () => {
        // A database that would run the first write last, as the priority lanes may.
        const issued: string[] = [];
        const landed: string[] = [];
        let releaseFirst: () => void = () => {};
        const sql = {
            Execute: async () => [],
            ExecuteJson: async () => '[]',
            ExecuteInsert: async () => 0,
            ExecuteNonQuery: async (statement: string, args?: Record<string, unknown>) => {
                if (!statement.startsWith('INSERT')) {
                    return 0;
                }
                const value = asText(args['@value']);
                issued.push(value);
                if (issued.length === 1) {
                    await new Promise<void>((resolve) => {
                        releaseFirst = resolve;
                    });
                }
                landed.push(value);
                return 1;
            }
        };
        const values = (encoded: string) => decode(encoded).map((cookie) => cookie.Value);
        const store = await new CookieStore().attach(sql);
        store.store(['auth=old; Path=/'], 'https://api.vrchat.cloud/');
        const older = store.save();
        await vi.waitUntil(() => issued.length === 1);
        // The older write holds its snapshot; the jar changes while it is pending.
        store.store(['auth=refreshed; Path=/'], 'https://api.vrchat.cloud/');
        const newer = store.save();
        await new Promise((resolve) => setTimeout(resolve, 10));
        releaseFirst();
        await Promise.all([older, newer]);
        expect(values(issued[0])).toEqual(['old']);
        expect(landed.map(values)).toEqual([['old'], ['refreshed']]);
        expect(store.isDirty).toBe(false);
    });

    it('stays dirty when a save fails, so the next one writes', async () => {
        vi.spyOn(log, 'error').mockImplementation(() => {});
        let fail = true;
        const sql = {
            Execute: async () => [],
            ExecuteJson: async () => '[]',
            ExecuteInsert: async () => 0,
            ExecuteNonQuery: vi.fn(async (statement: string) => {
                if (fail && statement.startsWith('INSERT')) {
                    throw new Error('database is locked');
                }
                return 1;
            })
        };
        try {
            const store = await new CookieStore().attach(sql);
            store.store(['auth=a; Path=/'], 'https://api.vrchat.cloud/');
            await store.save();
            expect(store.isDirty).toBe(true);
            expect(log.error).toHaveBeenCalledWith('Failed to save cookies: database is locked');

            fail = false;
            await store.save();
            expect(store.isDirty).toBe(false);
        } finally {
            vi.restoreAllMocks();
        }
    });

    it('loads nothing from a fresh database', async () => {
        const sqlite = new SQLiteShim().open(':memory:');
        try {
            const store = await (await new CookieStore().attach(sqlite)).load();
            expect(store.headerFor('https://api.vrchat.cloud/')).toBe('');
            expect(store.isDirty).toBe(false);
        } finally {
            sqlite.close();
        }
    });
});
