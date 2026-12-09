/**
 * Every method of the `database` facade the server runs is accounted for:
 * a user write, never wrapped, an event write, a read, or server-only. A
 * method upstream (or the fork) adds that fits none fails here, so someone
 * decides what it is instead of it slipping through.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { openDatabase, type DatabaseHandle } from '../../src/db/database.ts';
import {
    isWrappedUserWrite,
    NEVER_WRAPPED,
    NOT_WRAPPED_EVENT,
    PROVISIONAL_USER_WRITES,
    READ_PREFIXES
} from '../../src/db/user-writes.ts';
import { FEED_DEDUP_METHODS } from '../../src/feed-dedup.ts';
import { repoRoot } from '../../src/globals.ts';
import { SERVER_ONLY_DB_METHODS } from '../../src/http/rpc-db-policy.ts';

let dir: string;
let handle: DatabaseHandle;

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-user-writes-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
});

afterAll(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

const isRead = (method: string) => READ_PREFIXES.some((prefix) => method.startsWith(prefix));

/** Every class a method can be in, in the order they are decided. */
function classesOf(method: string): string[] {
    const classes: string[] = [];
    if (SERVER_ONLY_DB_METHODS.has(method)) {
        // Refused over RPC before anything else applies.
        return ['server'];
    }
    if (NEVER_WRAPPED.has(method)) {
        classes.push('never wrapped');
    }
    if (PROVISIONAL_USER_WRITES.has(method)) {
        classes.push('user');
    }
    if (NOT_WRAPPED_EVENT.has(method)) {
        classes.push('event');
    }
    if (isRead(method)) {
        classes.push('read');
    }
    return classes;
}

describe('the provisional user-write list', () => {
    it('accounts for every method of the facade, each exactly once', () => {
        const methods = Object.keys(handle.database).filter((name) => typeof handle.database[name] === 'function');
        expect(methods.length).toBeGreaterThan(100);
        const unclassified = methods.filter((method) => classesOf(method).length === 0);
        expect(unclassified, 'facade methods with no class: decide what each one is').toEqual([]);
        // The feed writers are both event writes and feed-dedup's; feed-dedup decides.
        const doubled = methods.filter(
            (method) => classesOf(method).filter((cls) => cls !== 'event' || !NEVER_WRAPPED.has(method)).length > 1
        );
        expect(doubled).toEqual([]);
    });

    it('names only methods the facade has', () => {
        const methods = new Set(Object.keys(handle.database));
        for (const list of [PROVISIONAL_USER_WRITES, NEVER_WRAPPED, NOT_WRAPPED_EVENT]) {
            expect([...list].filter((method) => !methods.has(method))).toEqual([]);
        }
    });

    it('never wraps maintenance or what feed-dedup wraps', () => {
        expect(isWrappedUserWrite('vacuum')).toBe(false);
        expect(isWrappedUserWrite('optimize')).toBe(false);
        for (const method of FEED_DEDUP_METHODS) {
            expect(isWrappedUserWrite(method)).toBe(false);
        }
        expect(isWrappedUserWrite('addFriendToLocalFavorites')).toBe(true);
        expect(isWrappedUserWrite('initUserTables')).toBe(true);
        expect(isWrappedUserWrite('getFriendLogCurrent')).toBe(false);
    });

    it('keeps addFriendLogHistoryArray to its one caller, the legacy friend-log import', () => {
        const callers: string[] = [];
        const walk = (folder: string) => {
            for (const entry of readdirSync(folder, { withFileTypes: true })) {
                const file = path.join(folder, entry.name);
                if (entry.isDirectory()) {
                    walk(file);
                } else if (/\.(js|ts|vue)$/.test(entry.name) && !/\.test\.|\.spec\./.test(entry.name)) {
                    const source = readFileSync(file, 'utf8');
                    if (/\.addFriendLogHistoryArray\(/.test(source)) {
                        callers.push(path.relative(repoRoot, file).replaceAll('\\', '/'));
                    }
                }
            }
        };
        walk(path.join(repoRoot, 'vrcx', 'src'));
        expect(callers).toEqual(['vrcx/src/stores/friend.js']);
    });
});
