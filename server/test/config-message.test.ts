/**
 * Settings changes on `/api/sync` (`configMessage` in `server/src/config-sync.ts`):
 * what a committed config write publishes, and what it never may.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Config } from '../../shared/protocol/messages.ts';
import { ConfigRepository } from '../../vrcx/src/services/config.js';
import { configMessage, PUBLISH_ALLOW_LIST, type CommittedConfigWrite } from '../src/config-sync.ts';
import { openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { groupInstanceRelay } from '../src/group-instance-relay.ts';
import { SERVER_ONLY_CONFIG_KEYS } from '../src/rpc-access.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';
import { createSyncHub } from '../src/sync/hub.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

/** Upstream's repository: `configMessage` reads the written string through its getters. */
const repository = new ConfigRepository();

function committed(
    method: string,
    key: string,
    stored: string | null,
    {
        fromClient = true,
        by = 'client-aaaa',
        version = 1
    }: { fromClient?: boolean; by?: string | null; version?: number } = {}
): CommittedConfigWrite {
    return { method, key, stored, version, by: fromClient ? by : null, fromClient };
}

describe('configMessage', () => {
    it('publishes the stored value, read as a client would read it, with its version', async () => {
        const message = await configMessage(committed('setString', 'VRCX_theme', 'stored', { version: 3 }), repository);
        expect(message).toEqual({
            t: 'config',
            key: 'VRCX_theme',
            value: 'stored',
            removed: false,
            version: 3,
            by: 'client-aaaa'
        });
        expect(Config.safeParse({ ...message, seq: 1 }).success).toBe(true);
    });

    it('publishes no server-only key, in any case, whoever wrote it', async () => {
        expect(SERVER_ONLY_CONFIG_KEYS.length).toBeGreaterThan(0);
        for (const key of SERVER_ONLY_CONFIG_KEYS) {
            for (const variant of [key, key.toLowerCase()]) {
                for (const fromClient of [true, false]) {
                    expect(
                        await configMessage(committed('setString', variant, 'x', { fromClient }), repository),
                        variant
                    ).toBeNull();
                    expect(
                        await configMessage(committed('remove', variant, null, { fromClient }), repository),
                        variant
                    ).toBeNull();
                }
            }
        }
    });

    it('publishes savedCredentials without its value', async () => {
        const stored = JSON.stringify({ usr_1: { loginParams: { password: 'secret' } } });
        const message = await configMessage(committed('setString', 'savedCredentials', stored), repository);
        expect(message).toEqual({
            t: 'config',
            key: 'savedCredentials',
            removed: false,
            version: 1,
            by: 'client-aaaa'
        });
        expect(JSON.stringify(message)).not.toContain('secret');
        expect(JSON.stringify(message)).not.toContain(PASSWORD_PLACEHOLDER);
    });

    it("never publishes the server's own write of savedCredentials, its version or its build", async () => {
        for (const key of ['savedCredentials', 'VRCX_branch', 'VRCX_lastVRCXVersion', 'lastUserLoggedIn', 'VRCX_id']) {
            expect(
                await configMessage(committed('setString', key, 'x', { fromClient: false }), repository),
                key
            ).toBeNull();
        }
    });

    it("publishes the server's own write of a setting or a key clients read", async () => {
        for (const key of ['VRCX_autoAcceptInviteRequests', 'isGameNoVR', 'VRCX_friendNumber_usr_1']) {
            expect(
                await configMessage(committed('setString', key, 'v', { fromClient: false }), repository),
                key
            ).toEqual({ t: 'config', key, value: 'v', removed: false, version: 1, by: null });
        }
        expect(PUBLISH_ALLOW_LIST).toContain('VRCX_autoAcceptInviteRequests');
        expect(PUBLISH_ALLOW_LIST).not.toContain('VRCX_branch');
        expect(PUBLISH_ALLOW_LIST).not.toContain('VRCX_lastVRCXVersion');
    });

    it('leaves out a value over 64 KiB', async () => {
        const message = await configMessage(committed('setString', 'k', 'x'.repeat(70_000)), repository);
        expect(message).toMatchObject({ key: 'k', removed: false });
        expect(message).not.toHaveProperty('value');
    });

    it('publishes a remove without a value', async () => {
        expect(await configMessage(committed('remove', 'k', null, { version: 2 }), repository)).toEqual({
            t: 'config',
            key: 'k',
            removed: true,
            version: 2,
            by: 'client-aaaa'
        });
    });

    it('leaves out a value that reads back as nothing, so clients read the key again', async () => {
        const message = await configMessage(committed('setString', 'k', 'undefined'), repository);
        expect(message).not.toHaveProperty('value');
    });

    it('skips derived caches, from a client or the server', async () => {
        for (const fromClient of [true, false]) {
            expect(
                await configMessage(
                    committed('setString', 'VRCX_currentUserGroups_usr_1', '[]', { fromClient }),
                    repository
                )
            ).toBeNull();
        }
    });

    it('reads each value back with the getter that matches its setter', async () => {
        expect((await configMessage(committed('setObject', 'k', '{"a":1}'), repository)).value).toEqual({ a: 1 });
        expect((await configMessage(committed('setBool', 'k', 'true'), repository)).value).toBe(true);
        expect((await configMessage(committed('setInt', 'k', '7'), repository)).value).toBe(7);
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
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true,
            publish: hub.publish
        });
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
                version: 1,
                by: 'writer-aaaa-0001'
            });
    });

    it('publishes the group instances the server fetched as an observed message', () => {
        const payload = { instances: [{ instanceId: 'wrld_1:1' }] };
        groupInstanceRelay.emit('update', payload);
        expect(published.at(-1)).toEqual({ t: 'observed', kind: 'groupInstances', items: [payload], by: null });
    });
});
