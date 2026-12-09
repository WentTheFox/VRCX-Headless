/**
 * `server/src/db-import.js` - the desktop client's one-time database transfer.
 * The load-bearing properties: a bad upload never reaches the live database,
 * and applying one keeps the server's own secrets (otherwise every client
 * token and API key dies) and takes a backup first.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { backupDirectoryFor } from '../src/db-backup.js';
import {
    SERVER_OWNED_CONFIG_KEYS,
    configRowKey,
    applyPendingImport,
    hasPendingImport,
    ImportError,
    pendingImportPath,
    receiveImport,
    resolveImportMaxBytes,
    stageImportFile,
    validateImportFile
} from '../src/db-import.js';

const TARGET = 18;

/** @type {string} */
let dir;
/** @type {string} */
let serverDb;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-import-'));
    serverDb = path.join(dir, 'server', 'VRCX.sqlite3');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/**
 * @param {string} file
 * @param {Record<string, string>} configs
 */
function makeDatabase(file, configs) {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE configs (`key` TEXT PRIMARY KEY, `value` TEXT)');
    const insert = db.prepare('INSERT INTO configs (`key`, `value`) VALUES (?, ?)');
    for (const [key, value] of Object.entries(configs)) {
        insert.run(configRowKey(key), value);
    }
    db.close();
}

/**
 * @param {string} file
 * @param {string} key
 * @returns {string | undefined}
 */
function readConfig(file, key) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return /** @type {any} */ (db.prepare('SELECT value FROM configs WHERE key = ?').get(configRowKey(key)))?.value;
    } finally {
        db.close();
    }
}

/**
 * @param {string} file
 * @returns {Buffer}
 */
function readBytes(file) {
    return /** @type {Buffer} */ (readFileSync(file));
}

describe('validateImportFile', () => {
    it('accepts a VRCX database at or below the target version', () => {
        const file = path.join(dir, 'ok.sqlite3');
        makeDatabase(file, { VRCX_databaseVersion: '17' });
        expect(validateImportFile(file, { targetVersion: TARGET })).toEqual({ version: 17 });
    });

    it('rejects something that is not SQLite', () => {
        const file = path.join(dir, 'junk.sqlite3');
        writeFileSync(file, 'definitely not a database'.repeat(100));
        expect(() => validateImportFile(file, { targetVersion: TARGET })).toThrow(/not a readable SQLite/);
    });

    it('rejects a database without a configs table', () => {
        const file = path.join(dir, 'other.sqlite3');
        const db = new DatabaseSync(file);
        db.exec('CREATE TABLE t (id INTEGER)');
        db.close();
        expect(() => validateImportFile(file, { targetVersion: TARGET })).toThrow(/no `configs` table/);
    });

    it('rejects a database VRCX never ran', () => {
        const file = path.join(dir, 'empty.sqlite3');
        makeDatabase(file, { something: 'else' });
        expect(() => validateImportFile(file, { targetVersion: TARGET })).toThrow(/no VRCX schema version/);
    });

    it('rejects a database newer than the server, with a 409', () => {
        const file = path.join(dir, 'new.sqlite3');
        makeDatabase(file, { VRCX_databaseVersion: String(TARGET + 1) });
        expect.assertions(2);
        try {
            validateImportFile(file, { targetVersion: TARGET });
        } catch (err) {
            expect(err).toBeInstanceOf(ImportError);
            expect(/** @type {ImportError} */ (err).status).toBe(409);
        }
    });
});

describe('receiveImport', () => {
    /**
     * @param {Buffer} body
     * @param {Record<string, string>} [headers]
     */
    function upload(body, headers = {}) {
        const stream = Readable.from([body.subarray(0, 100), body.subarray(100)]);
        return Object.assign(stream, { headers });
    }

    /** @returns {Buffer} */
    function validBody() {
        const file = path.join(dir, 'source.sqlite3');
        makeDatabase(file, { VRCX_databaseVersion: '17', lastUserLoggedIn: 'usr_x' });
        return readBytes(file);
    }

    beforeEach(() => {
        rmSync(path.dirname(serverDb), { recursive: true, force: true });
        mkdirSync(path.dirname(serverDb), { recursive: true });
    });

    it('stages a valid upload as import-pending and leaves nothing partial behind', async () => {
        const body = validBody();
        const sha256 = createHash('sha256').update(body).digest('hex');
        const result = await receiveImport(upload(body), serverDb, { expectedSha256: sha256 });
        expect(result).toMatchObject({ bytes: body.length, version: 17, sha256 });
        expect(hasPendingImport(serverDb)).toBe(true);
        expect(readdirSync(path.dirname(serverDb)).sort()).toEqual(['VRCX.sqlite3.import-pending']);
    });

    it('rejects a checksum mismatch and stages nothing', async () => {
        await expect(receiveImport(upload(validBody()), serverDb, { expectedSha256: 'ab'.repeat(32) })).rejects.toThrow(
            /SHA-256/
        );
        expect(readdirSync(path.dirname(serverDb))).toEqual([]);
    });

    it('rejects an upload over the size cap, from the declared length and from the stream', async () => {
        const body = validBody();
        await expect(
            receiveImport(upload(body, { 'content-length': String(body.length) }), serverDb, { maxBytes: 10 })
        ).rejects.toMatchObject({ status: 413 });
        await expect(receiveImport(upload(body), serverDb, { maxBytes: 10 })).rejects.toMatchObject({ status: 413 });
        expect(readdirSync(path.dirname(serverDb))).toEqual([]);
    });

    it('rejects an empty upload and a file that fails validation', async () => {
        await expect(receiveImport(upload(Buffer.alloc(0)), serverDb)).rejects.toMatchObject({ status: 400 });
        await expect(receiveImport(upload(Buffer.from('x'.repeat(500))), serverDb)).rejects.toMatchObject({
            status: 422
        });
        expect(readdirSync(path.dirname(serverDb))).toEqual([]);
    });
});

describe('applyPendingImport', () => {
    beforeEach(() => {
        mkdirSync(path.dirname(serverDb), { recursive: true });
    });

    it('does nothing without a staged import', async () => {
        expect(await applyPendingImport(serverDb)).toBe(false);
    });

    it('swaps the database, keeps the server secrets and takes a backup', async () => {
        makeDatabase(serverDb, {
            VRCX_databaseVersion: '18',
            VRCX_ServerTotpSecret: 'TOTP',
            VRCX_ServerSessionSecret: 'SESSION',
            VRCX_ServerApiKeys: '[{"id":1}]',
            lastUserLoggedIn: 'usr_server'
        });
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, {
            VRCX_databaseVersion: '17',
            lastUserLoggedIn: 'usr_desktop',
            VRCX_ServerTotpSecret: 'DESKTOP-WOULD-BE-WRONG'
        });
        stageImportFile(incoming, serverDb);
        expect(existsSync(pendingImportPath(serverDb))).toBe(true);

        // Stale sidecars of the old database must not be replayed onto the new one.
        writeFileSync(`${serverDb}-wal`, 'stale');
        writeFileSync(`${serverDb}-shm`, 'stale');

        expect(await applyPendingImport(serverDb, { keep: 0 })).toBe(true);

        // Checked before reading: even a read-only open of a WAL database can recreate them.
        expect(existsSync(`${serverDb}-wal`)).toBe(false);
        expect(existsSync(`${serverDb}-shm`)).toBe(false);
        expect(hasPendingImport(serverDb)).toBe(false);
        expect(readConfig(serverDb, 'lastUserLoggedIn')).toBe('usr_desktop');
        expect(readConfig(serverDb, 'VRCX_databaseVersion')).toBe('17');
        expect(readConfig(serverDb, 'VRCX_ServerTotpSecret')).toBe('TOTP');
        expect(readConfig(serverDb, 'VRCX_ServerSessionSecret')).toBe('SESSION');
        expect(readConfig(serverDb, 'VRCX_ServerApiKeys')).toBe('[{"id":1}]');
        // `keep: 0` (backups disabled) still backs up, because an import replaces everything.
        expect(readdirSync(backupDirectoryFor(serverDb))).toHaveLength(1);
    });

    it('applies onto a server that has no database yet', async () => {
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17' });
        stageImportFile(incoming, serverDb);
        expect(await applyPendingImport(serverDb)).toBe(true);
        expect(readConfig(serverDb, 'VRCX_databaseVersion')).toBe('17');
        expect(existsSync(backupDirectoryFor(serverDb))).toBe(false);
    });

    it('discards a staged file that no longer validates, instead of applying or retrying it', async () => {
        makeDatabase(serverDb, { VRCX_databaseVersion: '18', lastUserLoggedIn: 'usr_server' });
        writeFileSync(pendingImportPath(serverDb), 'garbage'.repeat(100));
        expect(await applyPendingImport(serverDb)).toBe(false);
        expect(hasPendingImport(serverDb)).toBe(false);
        expect(existsSync(`${pendingImportPath(serverDb)}.rejected`)).toBe(true);
        expect(readConfig(serverDb, 'lastUserLoggedIn')).toBe('usr_server');
    });

    it('lists exactly the config keys the server owns', () => {
        expect(SERVER_OWNED_CONFIG_KEYS).toEqual([
            'VRCX_ServerTotpSecret',
            'VRCX_ServerSessionSecret',
            'VRCX_ServerApiKeys'
        ]);
    });
});

describe('resolveImportMaxBytes', () => {
    it('uses the env var, and ignores a bad one', () => {
        expect(resolveImportMaxBytes({ VRCX_IMPORT_MAX_BYTES: '1000' })).toBe(1000);
        expect(resolveImportMaxBytes({ VRCX_IMPORT_MAX_BYTES: 'lots' })).toBeGreaterThan(1000);
        expect(resolveImportMaxBytes({})).toBeGreaterThan(1000);
    });
});
