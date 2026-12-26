/**
 * `PUT /api/import` (server/src/http-server.ts + db/import.ts) over real
 * HTTP: needs a session, stages a valid database, rejects a bad one, and
 * tells `serve` to restart only after the response is out.
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { hasPendingImport } from '../src/db/import.ts';
import { openDatabase } from '../src/db/database.ts';
import { setServerTotp } from '../src/http-auth.ts';
import { createHttpServer } from '../src/http-server.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

let dir: string;
let handle: any;
let server: import('node:http').Server;
let origin = '';
let token = '';
let stagedCalls = 0;
let desktopDb: Buffer;
let secret = '';

beforeEach(async () => {
    stagedCalls = 0;
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-import-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
    await handle.configRepository.init();
    secret = generateTotpSecret();
    await setServerTotp(handle, secret);

    ({ server } = await createHttpServer(handle, {
        onImportStaged: () => {
            stagedCalls++;
        }
    }));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as any).port}`;

    const login = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    token = (await login.json()).token;

    const file = path.join(dir, 'desktop.sqlite3');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE configs (`key` TEXT PRIMARY KEY, `value` TEXT)');
    db.exec("INSERT INTO configs VALUES ('config:vrcx_databaseversion', '17')");
    db.close();
    desktopDb = readFileSync(file);
});

afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    handle.close();
    rmSync(dir, { recursive: true, force: true });
});

function put(body: Buffer | string, headers: Record<string, string> = {}) {
    return fetch(`${origin}/api/import`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', ...headers },
        body: body as any
    });
}

describe('PUT /api/import', () => {
    it('needs a session', async () => {
        const response = await put(desktopDb);
        expect(response.status).toBe(401);
        expect(hasPendingImport(handle.databasePath)).toBe(false);
    });

    it("refuses the browser's session cookie and stages nothing", async () => {
        const login = await fetch(`${origin}/api/web/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(secret) })
        });
        const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
        expect(cookie).toMatch(/^vrcx_session=./);

        // A database body is not JSON, so the cookie rule stops it first.
        const asUpload = await put(desktopDb, { Cookie: cookie, Origin: origin });
        expect(asUpload.status).toBe(403);
        // Past that rule, the route itself takes only a bearer token.
        const asJson = await put('{}', { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' });
        expect(asJson.status).toBe(401);
        expect(hasPendingImport(handle.databasePath)).toBe(false);
        expect(stagedCalls).toBe(0);
    });

    it('rejects a body that is not a database, without asking for a restart', async () => {
        const response = await put('not a database'.repeat(50), { Authorization: `Bearer ${token}` });
        expect(response.status).toBe(422);
        expect((await response.json()).ok).toBe(false);
        expect(hasPendingImport(handle.databasePath)).toBe(false);
        expect(stagedCalls).toBe(0);
    });

    it('rejects a body that does not match its checksum', async () => {
        const response = await put(desktopDb, {
            Authorization: `Bearer ${token}`,
            'X-Vrcx-Sha256': 'cd'.repeat(32)
        });
        expect(response.status).toBe(422);
        expect(hasPendingImport(handle.databasePath)).toBe(false);
    });

    it('stages a valid database and then asks serve to restart', async () => {
        const response = await put(desktopDb, {
            Authorization: `Bearer ${token}`,
            'X-Vrcx-Sha256': createHash('sha256').update(desktopDb).digest('hex')
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, version: 17, restarting: true });
        expect(hasPendingImport(handle.databasePath)).toBe(true);
        await expect.poll(() => stagedCalls).toBe(1);
    });
});
