/**
 * Settings sync (`server/src/config-sync.ts`): a config write is relayed on
 * `/api/stream` to every other client, never back to the one that wrote it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { CONFIG_CHANGED_TYPE, configChangeFrame, normalizeClientId } from '../src/config-sync.ts';
import { openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { rpcReplacer } from '../../shared/protocol/codec.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

describe('configChangeFrame', () => {
    it('does not relay derived caches every client rewrites itself', () => {
        expect(
            configChangeFrame({ target: 'config', method: 'setString', args: ['VRCX_currentUserGroups_usr_1', '[]'] })
        ).toBeNull();
    });

    it('sends no frame for a server-only key, in any case', () => {
        for (const key of ['VRCX_ServerApiKeys', 'vrcx_serversessionsecret', 'SEEN_AVATARS_BACKFILL_CURSOR']) {
            expect(configChangeFrame({ target: 'config', method: 'setString', args: [key, 'secret'] }), key).toBeNull();
            expect(configChangeFrame({ target: 'config', method: 'remove', args: [key] }), key).toBeNull();
        }
    });

    it('sends no frame for a write the server ignored', () => {
        expect(
            configChangeFrame({ target: 'config', method: 'setBool', args: ['enablePrimaryPassword', true] })
        ).toBeNull();
        expect(configChangeFrame({ target: 'config', method: 'setInt', args: ['VRCX_databaseVersion', 1] })).toBeNull();
    });

    it('sends a saved-login change without its value', () => {
        const frame = JSON.parse(
            configChangeFrame({ target: 'config', method: 'setString', args: ['savedCredentials', '{"usr_1":{}}'] })
        );
        expect(frame).toEqual({ type: CONFIG_CHANGED_TYPE, key: 'savedCredentials', method: 'setString' });
    });

    it('describes config writes only', () => {
        expect(JSON.parse(configChangeFrame({ target: 'config', method: 'setBool', args: ['k', true] }))).toEqual({
            type: CONFIG_CHANGED_TYPE,
            key: 'k',
            method: 'setBool',
            value: true
        });
        expect(JSON.parse(configChangeFrame({ target: 'config', method: 'remove', args: ['k'] }))).toEqual({
            type: CONFIG_CHANGED_TYPE,
            key: 'k',
            method: 'remove'
        });
        expect(configChangeFrame({ target: 'config', method: 'getString', args: ['k'] })).toBeNull();
        expect(configChangeFrame({ target: 'db', method: 'setString', args: ['k', 'v'] })).toBeNull();
        expect(configChangeFrame({ target: 'config', method: 'setString', args: [42, 'v'] })).toBeNull();
    });
    it('relays the value the method was called with, not its wire encoding', () => {
        // What a client sends for `setString('k', undefined)` and `setObject('k', { list: new Set([1]) })`.
        const args = (value) => JSON.parse(JSON.stringify(['k', value], rpcReplacer));
        const undefinedFrame = JSON.parse(
            configChangeFrame({ target: 'config', method: 'setString', args: args(undefined) })
        );
        // The server stores 'undefined'; no inline value would match it, so clients re-read it instead.
        expect(undefinedFrame).not.toHaveProperty('value');
        const frame = configChangeFrame({ target: 'config', method: 'setObject', args: args({ list: new Set([1]) }) });
        expect(frame).not.toContain('__rpcType');
        // What the server stores for it (`JSON.stringify` of the decoded object).
        expect(JSON.parse(frame).value).toEqual({ list: {} });
    });
    it('relays an explicit null as null', () => {
        const frame = JSON.parse(configChangeFrame({ target: 'config', method: 'setObject', args: ['k', null] }));
        expect(frame.value).toBeNull();
    });

    it('leaves out a value too large to inline', () => {
        const frame = JSON.parse(
            configChangeFrame({ target: 'config', method: 'setString', args: ['k', 'x'.repeat(70_000)] })
        );
        expect(frame.key).toBe('k');
        expect('value' in frame).toBe(false);
    });
});

describe('normalizeClientId', () => {
    it('accepts ids that are safe to compare and rejects the rest', () => {
        expect(normalizeClientId('3f2b8c1e-aaaa-bbbb-cccc-123456789012')).not.toBeNull();
        expect(normalizeClientId('short')).toBeNull();
        expect(normalizeClientId('has spaces in it!')).toBeNull();
        expect(normalizeClientId(undefined)).toBeNull();
    });
});

describe('relay over /api/stream', () => {
    let dir;
    let handle;
    let server;
    let origin;
    let token;
    const sockets = [];

    const open = (clientId) =>
        new Promise<any>((resolve, reject) => {
            const messages: any[] = [];
            const ws = new WebSocket(`${origin.replace('http', 'ws')}/api/stream?client=${clientId}`, {
                headers: { Authorization: `Bearer ${token}` }
            });
            ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
            ws.on('open', () => resolve({ ws, messages }));
            ws.on('error', reject);
            sockets.push(ws);
        });

    const write = (clientId, method, args) =>
        fetch(`${origin}/api/rpc`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                ...(clientId ? { 'X-Vrcx-Client': clientId } : {})
            },
            body: JSON.stringify({ target: 'config', method, args })
        }).then((r) => r.json());

    const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-config-sync-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        const secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        ({ server } = await createHttpServer(handle));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        const login = await fetch(`${origin}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(secret) })
        }).then((r) => r.json());
        token = login.token;
    });

    afterAll(async () => {
        sockets.forEach((ws) => ws.terminate());
        await new Promise((resolve) => server.close(resolve));
        handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('tells the other clients, and not the writer', async () => {
        const writer = await open('writer-aaaa-0001');
        const other = await open('other-bbbb-0002');
        const result = await write('writer-aaaa-0001', 'setBool', ['VRCX_sync_test', true]);
        expect(result.ok).toBe(true);
        await settle();
        expect(other.messages).toEqual([
            { type: CONFIG_CHANGED_TYPE, key: 'VRCX_sync_test', method: 'setBool', value: true }
        ]);
        expect(writer.messages).toEqual([]);
    });

    it('sends everyone a write that names no client', async () => {
        const a = await open('client-cccc-0003');
        const b = await open('client-dddd-0004');
        await write(null, 'setString', ['VRCX_sync_anon', 'x']);
        await settle();
        expect(a.messages.some((m) => m.key === 'VRCX_sync_anon')).toBe(true);
        expect(b.messages.some((m) => m.key === 'VRCX_sync_anon')).toBe(true);
    });

    it('stays quiet for reads and failed calls', async () => {
        const watcher = await open('watch-eeee-0005');
        await write('someone-ffff-0006', 'getString', ['VRCX_sync_test', '']);
        await write('someone-ffff-0006', 'noSuchMethod', ['k']);
        await settle();
        expect(watcher.messages).toEqual([]);
    });
});
