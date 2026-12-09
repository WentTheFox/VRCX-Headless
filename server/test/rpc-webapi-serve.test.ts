/**
 * A client's `webapi.Execute` through `dispatchRpc` against `WebApi` set up
 * the way `serve` sets it up: the real shim from `installWebApi` with every
 * wrapper `serve` adds on top. The shim's own tests pass the RPC policy
 * straight in; these prove it still arrives once the wrappers are in place.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/update-release.ts', () => ({
    getUpdateInfo: vi.fn(async () => ({ available: false })),
    REPO_CONFIG_KEY: 'VRCX_forkUpdateRepo',
    isClientUpdateRepoAllowed: () => false
}));
vi.mock('../src/web-bundle.ts', () => ({ checkForWebBundleUpdate: vi.fn(async () => {}) }));

import { migrate, openDatabase } from '../src/db/database.ts';
import { installGroupInstanceRelay } from '../src/group-instance-relay.ts';
import { AUTH_ROUTE_REFUSAL, SAVED_CREDENTIALS_KEY } from '../src/rpc-access.ts';
import { dispatchRpc } from '../src/rpc.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';
import { WebApiShim } from '../src/shims/webapi.ts';
import { installWebApi } from '../src/webapi-init.ts';

// Fixture values only; nothing here is a real account.
const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const USERNAME = 'fixture user';
const STORED_PASSWORD = 'fixture-pw-stored';

/** Installs `WebApi` and its wrappers in the order `serve` does (`server/src/cli.ts`). */
async function installAsServe(handle: Awaited<ReturnType<typeof openDatabase>>) {
    await installWebApi(handle, { userAgent: 'VRCX 2026.07.18' });
    installGroupInstanceRelay(globalThis.WebApi);
}

const basic = (username: string, password: string) =>
    `Basic ${btoa(`${encodeURIComponent(username)}:${encodeURIComponent(password)}`)}`;

describe("a client's webapi.Execute through serve's WebApi", () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;
    let api: import('node:http').Server;
    let origin: string;
    let received: { url: string; authorization?: string }[];

    beforeAll(async () => {
        received = [];
        api = createServer((req, res) => {
            received.push({ url: req.url, authorization: req.headers.authorization });
            if (req.url.startsWith('/redirect-to?')) {
                res.writeHead(302, { Location: new URLSearchParams(req.url.split('?')[1]).get('to') });
                res.end();
                return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ id: USER_ID }));
        });
        await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
        origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;

        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-rpc-webapi-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await migrate(handle, { userId: USER_ID });
        await handle.configRepository.setString(
            SAVED_CREDENTIALS_KEY,
            JSON.stringify({
                [USER_ID]: {
                    user: { id: USER_ID },
                    loginParams: {
                        username: USERNAME,
                        password: STORED_PASSWORD,
                        endpoint: `${origin}/api/1`,
                        websocket: ''
                    }
                }
            })
        );
        await installAsServe(handle);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        delete globalThis.WebApi;
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
        await new Promise((resolve) => api.close(resolve));
    });

    const execute = (options: Record<string, unknown>) =>
        dispatchRpc(handle, { target: 'webapi', method: 'Execute', args: [options] });

    it('refuses a redirect to the pipeline token route without following it', async () => {
        const before = received.length;
        const reply = await execute({ url: `${origin}/redirect-to?to=%2Fapi%2F1%2Fauth`, method: 'GET' });

        expect(reply).toEqual({ ok: true, result: { Item1: -1, Item2: AUTH_ROUTE_REFUSAL } });
        expect(received.slice(before).map((request) => request.url)).toEqual(['/redirect-to?to=%2Fapi%2F1%2Fauth']);
    });

    it('completes a saved login with the stored password', async () => {
        const reply = await execute({
            url: `${origin}/api/1/auth/user`,
            method: 'GET',
            headers: { Authorization: basic(USERNAME, PASSWORD_PLACEHOLDER) }
        });

        expect(reply.result.Item1).toBe(200);
        expect(received.at(-1).authorization).toBe(basic(USERNAME, STORED_PASSWORD));
    });

    it("passes every argument through to the shim's Execute", async () => {
        // A wrapper that drops arguments would run a client's request as the
        // server's own: this catches any wrapper `installAsServe` adds.
        const spy = vi.spyOn(WebApiShim.prototype, 'Execute').mockResolvedValue({ Item1: 200, Item2: '{}' });
        const scratch = await openDatabase({ databasePath: path.join(dir, 'scratch.sqlite3'), create: true });
        const saved = globalThis.WebApi;
        try {
            await installAsServe(scratch);
            const options = { url: `${origin}/echo` };
            const extra = [{ policy: true }, 'third', 4];
            await globalThis.WebApi.Execute(options, ...(extra as [any]));

            expect(spy).toHaveBeenCalledWith(options, ...extra);
        } finally {
            globalThis.WebApi = saved;
            await scratch.close();
        }
    });
});
