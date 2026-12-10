/**
 * Settings changes on `/api/sync` (`configMessage` in `server/src/config-sync.ts`):
 * what a client's config write publishes, and what it never may.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { rpcReplacer } from '../../shared/protocol/codec.ts';
import { Config } from '../../shared/protocol/messages.ts';
import { configMessage } from '../src/config-sync.ts';
import { openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { groupInstanceRelay } from '../src/group-instance-relay.ts';
import { SERVER_ONLY_CONFIG_KEYS } from '../src/rpc-access.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';
import { createSyncHub } from '../src/sync/hub.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

/** A repository that answers reads with what the test stored, as the server's would after the write. */
function repository(stored: Record<string, unknown>) {
    const read = async (key: string, fallback: unknown) => (key in stored ? stored[key] : fallback);
    return {
        getString: read,
        getBool: read,
        getInt: read,
        getFloat: read,
        getObject: read,
        getArray: read
    };
}

const write = (method: string, args: unknown[]) => ({
    target: 'config',
    method,
    args: JSON.parse(JSON.stringify(args, rpcReplacer))
});

describe('configMessage', () => {
    it('publishes the stored value, read as a client would read it, not the request value', async () => {
        const message = await configMessage(
            write('setString', ['VRCX_theme', 'requested']),
            'client-aaaa',
            repository({ VRCX_theme: 'stored' })
        );
        expect(message).toEqual({
            t: 'config',
            key: 'VRCX_theme',
            value: 'stored',
            removed: false,
            version: 0,
            by: 'client-aaaa'
        });
        expect(Config.safeParse({ ...message, seq: 1 }).success).toBe(true);
    });

    it('publishes no server-only key, in any case', async () => {
        expect(SERVER_ONLY_CONFIG_KEYS.length).toBeGreaterThan(0);
        for (const key of SERVER_ONLY_CONFIG_KEYS) {
            for (const variant of [key, key.toLowerCase()]) {
                expect(
                    await configMessage(write('setString', [variant, 'x']), null, repository({ [variant]: 'x' })),
                    variant
                ).toBeNull();
                expect(await configMessage(write('remove', [variant]), null, repository({})), variant).toBeNull();
            }
        }
    });

    it('publishes savedCredentials without its value', async () => {
        const stored = { savedCredentials: JSON.stringify({ usr_1: { loginParams: { password: 'secret' } } }) };
        const message = await configMessage(write('setString', ['savedCredentials', '{}']), null, repository(stored));
        expect(message).toEqual({ t: 'config', key: 'savedCredentials', removed: false, version: 0, by: null });
        expect(JSON.stringify(message)).not.toContain('secret');
        expect(JSON.stringify(message)).not.toContain(PASSWORD_PLACEHOLDER);
    });

    it('leaves out a value over 64 KiB', async () => {
        const message = await configMessage(
            write('setString', ['k', 'x']),
            null,
            repository({ k: 'x'.repeat(70_000) })
        );
        expect(message).toMatchObject({ key: 'k', removed: false });
        expect(message).not.toHaveProperty('value');
    });

    it('publishes a remove without a value', async () => {
        expect(await configMessage(write('remove', ['k']), 'client-aaaa', repository({ k: 'gone?' }))).toEqual({
            t: 'config',
            key: 'k',
            removed: true,
            version: 0,
            by: 'client-aaaa'
        });
    });

    it('leaves out a value that reads back as nothing, so clients read the key again', async () => {
        const message = await configMessage(write('setString', ['k', undefined]), null, repository({}));
        expect(message).not.toHaveProperty('value');
    });

    it('skips derived caches, ignored writes, reads and other targets', async () => {
        const repo = repository({});
        expect(await configMessage(write('setString', ['VRCX_currentUserGroups_usr_1', '[]']), null, repo)).toBeNull();
        expect(await configMessage(write('setBool', ['enablePrimaryPassword', true]), null, repo)).toBeNull();
        expect(await configMessage(write('getString', ['k']), null, repo)).toBeNull();
        expect(await configMessage({ target: 'db', method: 'setString', args: ['k', 'v'] }, null, repo)).toBeNull();
        expect(await configMessage(write('setString', [42, 'v']), null, repo)).toBeNull();
        expect(await configMessage(null, null, repo)).toBeNull();
    });

    it('reads an object back with the matching getter', async () => {
        const message = await configMessage(write('setObject', ['k', { a: 1 }]), null, repository({ k: { a: 1 } }));
        expect(message.value).toEqual({ a: 1 });
    });
});

describe('publishing on the sync hub', () => {
    let dir: string;
    let handle: any;
    let server: import('node:http').Server;
    let origin: string;
    let token: string;
    const published: any[] = [];
    const hub = createSyncHub({ serverVersion: '20261114.10' });
    const realPublish = hub.publish;
    hub.publish = (message) => {
        published.push(message);
        return realPublish(message);
    };

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-config-message-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
        const secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        ({ server } = await createHttpServer(handle, { syncHub: hub }));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
        token = (
            await fetch(`${origin}/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: generateTotpCode(secret) })
            }).then((r) => r.json())
        ).token;
    });

    afterAll(async () => {
        await new Promise((resolve) => server.close(resolve));
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it("publishes a client's config write with the writer's id", async () => {
        const reply = await fetch(`${origin}/api/rpc`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
                'X-Vrcx-Client': 'writer-aaaa-0001'
            },
            body: JSON.stringify({ target: 'config', method: 'setBool', args: ['VRCX_sync_message', true] })
        }).then((r) => r.json());
        expect(reply.ok).toBe(true);
        await expect
            .poll(() => published.find((m) => m.t === 'config'))
            .toEqual({
                t: 'config',
                key: 'VRCX_sync_message',
                value: true,
                removed: false,
                version: 0,
                by: 'writer-aaaa-0001'
            });
    });

    it('publishes the group instances the server fetched as an observed message', () => {
        const payload = { instances: [{ instanceId: 'wrld_1:1' }] };
        groupInstanceRelay.emit('update', payload);
        expect(published.at(-1)).toEqual({ t: 'observed', kind: 'groupInstances', items: [payload], by: null });
    });
});
