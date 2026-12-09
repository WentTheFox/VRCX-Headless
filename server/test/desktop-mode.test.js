/**
 * The desktop client's opt-in headless mode, main-process side
 * (`src-electron/desktopMode.js`, `headlessTransfer.js`): which mode an
 * install is in, and the one-time move of the local database to a server.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// CommonJS, loaded by the Electron main process.
const require = createRequire(import.meta.url);

/** @type {Map<string, (...args: any[]) => any>} */
const handlers = new Map();
require.cache[require.resolve('electron')] = /** @type {any} */ ({
    id: 'electron',
    filename: 'electron',
    loaded: true,
    exports: { ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) } }
});

const desktopMode = require('../../vrcx/src-electron/desktopMode.js');
const headlessTransfer = require('../../vrcx/src-electron/headlessTransfer.js');

/** @param {Record<string, string>} [initial] */
function fakeStorage(initial = {}) {
    const values = new Map(Object.entries(initial));
    return {
        values,
        Get: (key) => values.get(key) ?? '',
        Set: (key, value) => values.set(key, value),
        Save: vi.fn()
    };
}

describe('getDesktopMode', () => {
    it('is local for a fresh install', () => {
        expect(desktopMode.getDesktopMode(fakeStorage())).toBe('local');
    });

    it('keeps an install that already has a server headless, without the key', () => {
        expect(desktopMode.getDesktopMode(fakeStorage({ VRCX_Servers: '[{"url":"https://a"}]' }))).toBe('headless');
        expect(desktopMode.getDesktopMode(fakeStorage({ VRCX_ServerUrl: 'https://a' }))).toBe('headless');
    });

    it('treats an empty or corrupt server list as no server', () => {
        expect(desktopMode.getDesktopMode(fakeStorage({ VRCX_Servers: '[]' }))).toBe('local');
        expect(desktopMode.getDesktopMode(fakeStorage({ VRCX_Servers: '{nope' }))).toBe('local');
    });

    it('lets the stored mode win', () => {
        const storage = fakeStorage({ VRCX_Servers: '[{"url":"https://a"}]' });
        desktopMode.setDesktopMode(storage, 'local');
        expect(desktopMode.getDesktopMode(storage)).toBe('local');
        expect(storage.Save).toHaveBeenCalled();
    });
});

describe('mode hooks', () => {
    it("opens upstream's database and VRChat session only in local mode", () => {
        const init = { SQLite: vi.fn(), WebApi: vi.fn() };
        const interop = { getDotNetObject: (name) => ({ Init: init[name] }) };
        desktopMode.initLocalNative(interop, fakeStorage({ VRCX_DesktopMode: 'headless' }));
        expect(init.SQLite).not.toHaveBeenCalled();
        desktopMode.initLocalNative(interop, fakeStorage());
        expect(init.SQLite).toHaveBeenCalledOnce();
        expect(init.WebApi).toHaveBeenCalledOnce();
    });

    it('waits for a server session only in headless mode', async () => {
        const connection = { connectDefaultServer: vi.fn().mockResolvedValue(false) };
        expect(await desktopMode.connectForMode(connection, fakeStorage())).toBe(true);
        expect(connection.connectDefaultServer).not.toHaveBeenCalled();
        expect(await desktopMode.connectForMode(connection, fakeStorage({ VRCX_DesktopMode: 'headless' }))).toBe(false);
    });

    it('hands the renderer the mode', () => {
        expect(desktopMode.rendererArguments(fakeStorage())).toEqual(['--vrcx-mode=local']);
    });
});

describe('the move to a server', () => {
    /** @type {string} */
    let dir;
    /** @type {http.Server} */
    let server;
    let origin = '';
    /** @type {{ headers: http.IncomingHttpHeaders; body: Buffer } | null} */
    let received;
    let answer = { status: 200, body: { ok: true } };
    let host;
    let storage;
    let connection;

    beforeEach(async () => {
        handlers.clear();
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-mode-'));
        received = null;
        answer = { status: 200, body: { ok: true } };
        server = http.createServer((req, res) => {
            const chunks = [];
            req.on('data', (chunk) => chunks.push(chunk));
            req.on('end', () => {
                received = { headers: req.headers, body: Buffer.concat(chunks) };
                res.writeHead(answer.status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(answer.body));
            });
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        origin = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;

        // The local database: what .NET's SQLite would VACUUM INTO a file.
        const local = new DatabaseSync(path.join(dir, 'local.sqlite3'));
        local.exec('CREATE TABLE configs (`key` TEXT PRIMARY KEY, `value` TEXT)');
        local.exec("INSERT INTO configs VALUES ('config:vrcx_databaseversion', '18')");

        storage = fakeStorage();
        connection = {
            requestLoginToken: vi.fn().mockResolvedValue({ ok: true, url: origin, token: 'tok' }),
            upsertServer: vi.fn()
        };
        host = {
            getMainWindow: () => ({
                isDestroyed: () => false,
                webContents: { send: vi.fn() },
                loadFile: vi.fn()
            }),
            getVRCXStorage: () => storage,
            loadRealApp: vi.fn(),
            restartApp: vi.fn(),
            rootDir: dir,
            callDotNetMethodChecked: vi.fn(async (className, method, args) => {
                if (className === 'SQLite') {
                    // What node-api-dotnet needs for the IDictionary parameter.
                    if (!(args[1] instanceof Map)) {
                        throw new Error('JSValue cannot be casted to target type JSMap.');
                    }
                    local.exec(args[0]);
                }
            })
        };
        headlessTransfer.install(host, connection);
        host.local = local;
    });

    afterEach(async () => {
        host.local.close();
        await new Promise((resolve) => server.close(resolve));
        rmSync(dir, { recursive: true, force: true });
    });

    it('uploads a snapshot with its checksum, then becomes the headless client', async () => {
        const result = await handlers.get('vrcx-mode-transfer')({}, origin, '123456');
        expect(result).toEqual({ ok: true });
        await vi.waitFor(() => expect(host.restartApp).toHaveBeenCalled());

        expect(host.callDotNetMethodChecked).toHaveBeenCalledWith('WebApi', 'SaveCookies', []);
        expect(received.headers.authorization).toBe('Bearer tok');
        expect(received.headers['x-vrcx-sha256']).toBe(createHash('sha256').update(received.body).digest('hex'));
        // What arrived is the database, not a stand-in.
        const copy = path.join(dir, 'received.sqlite3');
        writeFileSync(copy, received.body);
        const check = new DatabaseSync(copy, { readOnly: true });
        expect(check.prepare("SELECT value FROM configs WHERE key = 'config:vrcx_databaseversion'").get()).toEqual({
            value: '18'
        });
        check.close();

        expect(connection.upsertServer).toHaveBeenCalledWith(origin, 'tok', { isDefault: true });
        expect(storage.values.get('VRCX_DesktopMode')).toBe('headless');
    });

    it('stays local, and reports why, when the server turns the upload down', async () => {
        answer = { status: 409, body: { ok: false, error: 'Update the server first.' } };
        await handlers.get('vrcx-mode-transfer')({}, origin, '123456');
        await vi.waitFor(async () => expect((await handlers.get('vrcx-transfer-state')()).phase).toBe('error'));

        expect((await handlers.get('vrcx-transfer-state')()).error).toBe('Update the server first.');
        expect(host.restartApp).not.toHaveBeenCalled();
        expect(connection.upsertServer).not.toHaveBeenCalled();
        expect(storage.values.has('VRCX_DesktopMode')).toBe(false);

        await handlers.get('vrcx-transfer-abort')();
        expect(host.loadRealApp).toHaveBeenCalled();
    });

    it('does not start without a valid login', async () => {
        connection.requestLoginToken.mockResolvedValue({ ok: false, error: 'Invalid code' });
        expect(await handlers.get('vrcx-mode-transfer')({}, origin, '000000')).toEqual({
            ok: false,
            error: 'Invalid code'
        });
        expect(host.callDotNetMethodChecked).not.toHaveBeenCalled();
    });

    it('joins a server that has its data without sending anything', async () => {
        expect(await handlers.get('vrcx-mode-use-server')({}, origin, '123456')).toEqual({ ok: true });
        expect(received).toBeNull();
        expect(connection.upsertServer).toHaveBeenCalledWith(origin, 'tok', { isDefault: true });
        expect(storage.values.get('VRCX_DesktopMode')).toBe('headless');
        expect(host.restartApp).toHaveBeenCalled();
    });

    it('refuses to run again once headless', async () => {
        storage.Set('VRCX_DesktopMode', 'headless');
        expect(await handlers.get('vrcx-mode-transfer')({}, origin, '123456')).toMatchObject({ ok: false });
        expect(await handlers.get('vrcx-mode-use-server')({}, origin, '123456')).toMatchObject({ ok: false });
    });
});
