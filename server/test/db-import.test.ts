/**
 * `server/src/db/import.ts` - the desktop client's one-time database transfer.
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

import { backupDirectoryFor } from '../src/db/backup.ts';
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
} from '../src/db/import.ts';

const TARGET = 18;

let dir: string;
let serverDb: string;

beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-import-'));
    serverDb = path.join(dir, 'server', 'VRCX.sqlite3');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

function makeDatabase(file: string, configs: Record<string, string>) {
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE configs (`key` TEXT PRIMARY KEY, `value` TEXT)');
    const insert = db.prepare('INSERT INTO configs (`key`, `value`) VALUES (?, ?)');
    for (const [key, value] of Object.entries(configs)) {
        insert.run(configRowKey(key), value);
    }
    db.close();
}

function readConfig(file: string, key: string): string | undefined {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
        return (db.prepare('SELECT value FROM configs WHERE key = ?').get(configRowKey(key)) as any)?.value;
    } finally {
        db.close();
    }
}

function readBytes(file: string): Buffer {
    return readFileSync(file);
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
        let error: unknown;
        try {
            validateImportFile(file, { targetVersion: TARGET });
        } catch (err) {
            error = err;
        }
        expect(error).toBeInstanceOf(ImportError);
        expect((error as ImportError).status).toBe(409);
    });
});

describe('receiveImport', () => {
    function upload(body: Buffer, headers: Record<string, string> = {}) {
        const stream = Readable.from([body.subarray(0, 100), body.subarray(100)]);
        return Object.assign(stream, { headers });
    }

    function validBody(): Buffer {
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
        expect(readdirSync(path.dirname(serverDb)).toSorted()).toEqual(['VRCX.sqlite3.import-pending']);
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

    it('still backs up and applies the import when the request record cannot be emptied', async () => {
        makeDatabase(serverDb, { VRCX_databaseVersion: '18', lastUserLoggedIn: 'usr_server' });
        const db = new DatabaseSync(serverDb);
        db.exec('CREATE TABLE rpc_request (id TEXT PRIMARY KEY, reply TEXT)');
        db.exec("INSERT INTO rpc_request VALUES ('one', 'a stored reply')");
        // Copied into the snapshot, where it makes emptying the table fail.
        db.exec("CREATE TRIGGER keep BEFORE DELETE ON rpc_request BEGIN SELECT RAISE(ABORT, 'kept'); END");
        db.close();
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17', lastUserLoggedIn: 'usr_desktop' });
        stageImportFile(incoming, serverDb);

        expect(await applyPendingImport(serverDb)).toBe(true);
        expect(readConfig(serverDb, 'lastUserLoggedIn')).toBe('usr_desktop');
        expect(readdirSync(backupDirectoryFor(serverDb)).filter((file) => file.endsWith('.sqlite3.gz'))).toHaveLength(
            1
        );
    });

    it("carries the server's revoked sessions into the imported database", async () => {
        makeDatabase(serverDb, { VRCX_databaseVersion: '18' });
        const db = new DatabaseSync(serverDb);
        db.exec('CREATE TABLE revoked_session (jti TEXT PRIMARY KEY, exp INTEGER)');
        db.prepare('INSERT INTO revoked_session (jti, exp) VALUES (?, ?)').run('jti-logged-out', 4102444800000);
        db.close();
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17' });
        stageImportFile(incoming, serverDb);

        expect(await applyPendingImport(serverDb)).toBe(true);

        const swapped = new DatabaseSync(serverDb, { readOnly: true });
        try {
            expect(swapped.prepare('SELECT jti, exp FROM revoked_session').all()).toEqual([
                { jti: 'jti-logged-out', exp: 4102444800000 }
            ]);
        } finally {
            swapped.close();
        }
    });

    /** Creates `revoked_session` in `file` holding `rows`. */
    function addRevoked(file: string, rows: [string, number][]) {
        const db = new DatabaseSync(file);
        db.exec('CREATE TABLE revoked_session (jti TEXT PRIMARY KEY, exp INTEGER)');
        for (const [jti, exp] of rows) {
            db.prepare('INSERT INTO revoked_session (jti, exp) VALUES (?, ?)').run(jti, exp);
        }
        db.close();
    }

    function readRevoked(file: string) {
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            return db.prepare('SELECT jti, exp FROM revoked_session ORDER BY jti').all();
        } finally {
            db.close();
        }
    }

    it("keeps a revocation the imported database marks expired, and drops the imported database's own list", async () => {
        makeDatabase(serverDb, { VRCX_databaseVersion: '18', VRCX_ServerSessionSecret: 'SESSION' });
        addRevoked(serverDb, [['jti-logged-out', 4102444800000]]);
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17' });
        // Expired rows are pruned at startup, which would make the logged-out
        // token valid again under the carried-over secret.
        addRevoked(incoming, [
            ['jti-logged-out', 0],
            ['jti-from-elsewhere', 4102444800000]
        ]);
        stageImportFile(incoming, serverDb);

        expect(await applyPendingImport(serverDb)).toBe(true);

        expect(readRevoked(serverDb)).toEqual([{ jti: 'jti-logged-out', exp: 4102444800000 }]);
    });

    it("merges the server's revocations into the imported list when no session secret is carried over", async () => {
        makeDatabase(serverDb, { VRCX_databaseVersion: '18' });
        addRevoked(serverDb, [['jti-logged-out', 4102444800000]]);
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17', VRCX_ServerSessionSecret: 'IMPORTED' });
        addRevoked(incoming, [
            ['jti-logged-out', 0],
            ['jti-imported', 4102444800000]
        ]);
        stageImportFile(incoming, serverDb);

        expect(await applyPendingImport(serverDb)).toBe(true);

        expect(readRevoked(serverDb)).toEqual([
            { jti: 'jti-imported', exp: 4102444800000 },
            { jti: 'jti-logged-out', exp: 4102444800000 }
        ]);
    });

    it('rotates the session secret when the revoked sessions cannot be read', async () => {
        makeDatabase(serverDb, {
            VRCX_databaseVersion: '18',
            VRCX_ServerTotpSecret: 'TOTP',
            VRCX_ServerSessionSecret: 'SESSION'
        });
        const db = new DatabaseSync(serverDb);
        // Unreadable as the server reads it: no `exp` column.
        db.exec('CREATE TABLE revoked_session (jti TEXT PRIMARY KEY)');
        db.close();
        const incoming = path.join(dir, 'desktop.sqlite3');
        makeDatabase(incoming, { VRCX_databaseVersion: '17', VRCX_ServerSessionSecret: 'IMPORTED' });
        stageImportFile(incoming, serverDb);

        expect(await applyPendingImport(serverDb)).toBe(true);

        expect(readConfig(serverDb, 'VRCX_ServerTotpSecret')).toBe('TOTP');
        // Neither the server's secret, whose revocations are lost, nor the imported one: the server issues a new one.
        expect(readConfig(serverDb, 'VRCX_ServerSessionSecret')).toBeUndefined();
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
