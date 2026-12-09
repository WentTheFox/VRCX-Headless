/**
 * The server refuses to start on a SQLite older than the one it needs to
 * share a WAL database between connections.
 */
import { describe, expect, it } from 'vitest';

import { assertSqliteVersion, compareVersions, MIN_SQLITE_VERSION } from '../../src/db/sqlite-version.ts';

describe('assertSqliteVersion', () => {
    it('accepts the floor itself', () => {
        expect(() => assertSqliteVersion(MIN_SQLITE_VERSION)).not.toThrow();
    });

    it('accepts a newer patch, minor or major', () => {
        expect(() => assertSqliteVersion('3.51.4')).not.toThrow();
        expect(() => assertSqliteVersion('3.53.4')).not.toThrow();
        expect(() => assertSqliteVersion('4.0.0')).not.toThrow();
    });

    it('compares parts as numbers, not as text', () => {
        // As text, '3.9.0' sorts after '3.51.3'.
        expect(() => assertSqliteVersion('3.9.0')).toThrow(/SQLite 3\.9\.0/);
        expect(() => assertSqliteVersion('3.100.0')).not.toThrow();
    });

    it('refuses an older patch', () => {
        expect(() => assertSqliteVersion('3.51.2')).toThrow(/SQLite 3\.51\.2/);
    });

    it('refuses an older major', () => {
        expect(() => assertSqliteVersion('2.99.99')).toThrow(/SQLite 2\.99\.99/);
    });

    it('names the bundled and the required version', () => {
        expect(() => assertSqliteVersion('3.45.1')).toThrow(/SQLite 3\.45\.1.*SQLite 3\.51\.3 or later/);
    });

    it('refuses a Node with no SQLite', () => {
        expect(() => assertSqliteVersion('')).toThrow(/SQLite \(none\).*needs SQLite 3\.51\.3/);
    });

    it('passes on the Node running the tests', () => {
        expect(() => assertSqliteVersion()).not.toThrow();
    });
});

describe('compareVersions', () => {
    it('treats a missing part as 0', () => {
        expect(compareVersions('3.51', '3.51.0')).toBe(0);
        expect(compareVersions('3.51', '3.51.1')).toBeLessThan(0);
    });
});
