/**
 * The database manifest (`shared/protocol/db-manifest.ts`) against the facade
 * the server actually runs: every method has exactly one entry, every entry a
 * method, and the classes keep the rules that make them safe. A method
 * upstream (or the fork) adds fails here until someone classes it.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DB_CLIENT_METHODS } from '../../shared/protocol/access.ts';
import {
    classifyDbCall,
    DB_MANIFEST,
    emptyDbValue,
    FRIEND_LOG_TYPES_DERIVED,
    FRIEND_LOG_TYPES_FROM_CLIENT,
    type DbMethodEntry
} from '../../shared/protocol/db-manifest.ts';
import { RowSet } from '../../shared/protocol/messages.ts';
import { openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import { isWrappedUserWrite, NEVER_WRAPPED } from '../src/db/user-writes.ts';
import { FEED_DEDUP_METHODS } from '../src/feed-dedup.ts';
import { SERVER_ONLY_DB_METHODS } from '../src/http/rpc-db-policy.ts';
import { dispatchRpc } from '../src/rpc.ts';
import { expectFound, parseSource, UPSTREAM_SRC } from './contract/scan.ts';

let dir: string;
let handle: DatabaseHandle;

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-db-manifest-'));
    handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
});

afterAll(async () => {
    await handle.close();
    rmSync(dir, { recursive: true, force: true });
});

function facadeMethods(): string[] {
    return Object.keys(handle.database).filter((name) => typeof handle.database[name] === 'function');
}

/**
 * The facade methods a manifest has no entry for, and the entries that name
 * no method. Throws on an empty facade, so a test that stopped seeing it fails.
 */
function compare(methods: string[], manifest: Readonly<Record<string, DbMethodEntry>>) {
    expectFound(methods, 'facade methods');
    const facade = new Set(methods);
    return {
        unclassified: methods.filter((method) => !Object.hasOwn(manifest, method)),
        stale: Object.keys(manifest).filter((method) => !facade.has(method))
    };
}

describe('the manifest and the facade', () => {
    it('has one entry per facade method, the fork-added ones included, and none for a method that is gone', () => {
        const methods = facadeMethods();
        expect(methods.length).toBeGreaterThan(150);
        // Installed onto the facade by the server at start, not by upstream.
        expect(methods).toContain('getSeenAvatarsByOwner');
        expect(compare(methods, DB_MANIFEST)).toEqual({ unclassified: [], stale: [] });
    });

    it('notices an entry deleted by hand, and fails on an empty facade', () => {
        const { addAvatarTag: _deleted, ...edited } = DB_MANIFEST;
        expect(compare(facadeMethods(), edited).unclassified).toEqual(['addAvatarTag']);
        expect(() => compare([], DB_MANIFEST)).toThrow(/found no facade methods/);
    });

    it('classes every migration, table fix and raw transaction server', () => {
        // Read from upstream's tableAlter and tableFixes modules, plus begin and commit.
        const serverOnly = [...SERVER_ONLY_DB_METHODS];
        expect(serverOnly).toEqual(
            expect.arrayContaining(['begin', 'commit', 'upgradeDatabaseVersion', 'fixNegativeGPS'])
        );
        expect(serverOnly.length).toBeGreaterThan(10);
        expect(serverOnly.filter((method) => DB_MANIFEST[method]?.class !== 'server')).toEqual([]);
    });

    it('classes a get, lookup, search or has method read, unless it is a table fix', () => {
        const misclassed = Object.entries(DB_MANIFEST).filter(
            ([method, entry]) =>
                /^(get|lookup|search|has)[A-Z]/.test(method) && entry.class !== 'read' && entry.class !== 'server'
        );
        expect(misclassed).toEqual([]);
        expect(
            Object.entries(DB_MANIFEST)
                .filter(([method, entry]) => entry.class === 'read' && !/^(get|lookup|search|has)[A-Z]/.test(method))
                .map(([method]) => method)
        ).toEqual([]);
    });

    it('names a pushed set only the protocol knows, with returnsRow, and an empty value for every write a client may lose', () => {
        const entries = Object.entries(DB_MANIFEST);
        const withSet = entries.filter(([, entry]) => entry.set !== undefined);
        expect(withSet.filter(([, entry]) => !RowSet.options.includes(entry.set) || !entry.returnsRow)).toEqual([]);
        expect(
            entries.filter(
                ([, entry]) => (entry.class === 'event' || entry.class === 'byArgument') && entry.empty === undefined
            )
        ).toEqual([]);
        expect(emptyDbValue('addGamelogJoinLeaveBulk')).toEqual([]);
        expect(emptyDbValue('addGPSToDatabase')).toBeUndefined();
    });
});

/** An object literal with a spread and a `rowId` member: the inserted row with its id. */
function isRowLiteral(expression: ts.Expression): boolean {
    const literals: ts.ObjectLiteralExpression[] = [];
    const collect = (node: ts.Node) => {
        if (ts.isObjectLiteralExpression(node)) {
            literals.push(node);
        }
        ts.forEachChild(node, collect);
    };
    collect(expression);
    return literals.some(
        (literal) =>
            literal.properties.some(ts.isSpreadAssignment) &&
            literal.properties.some((property) => property.name?.getText() === 'rowId')
    );
}

/** Methods of `src/services/database/*.js` that return the row they inserted, `{ ...entry, rowId }`. */
function upstreamRowReturners(): string[] {
    const folder = path.join(UPSTREAM_SRC, 'services', 'database');
    const found: string[] = [];
    for (const file of readdirSync(folder).filter((name) => name.endsWith('.js') && !name.includes('.test.'))) {
        const visit = (node: ts.Node) => {
            if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.body) {
                const returnsRow = (inner: ts.Node): boolean =>
                    (ts.isReturnStatement(inner) && !!inner.expression && isRowLiteral(inner.expression)) ||
                    (!ts.isFunctionLike(inner) && ts.forEachChild(inner, returnsRow) === true);
                if (ts.forEachChild(node.body, returnsRow) === true) {
                    found.push(node.name.text);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(parseSource(path.join(folder, file)));
    }
    return expectFound(found, 'database methods that return their row');
}

describe('rows', () => {
    it('gives every method that returns its inserted row a set, whatever its class', () => {
        const returners = upstreamRowReturners();
        expect(returners).toContain('addGPSToDatabase');
        expect(returners.filter((method) => !DB_MANIFEST[method]?.set)).toEqual([]);
        // The bulk writer returns the single writer's rows.
        expect(
            Object.entries(DB_MANIFEST)
                .filter(([method, entry]) => entry.returnsRow && !returners.includes(method))
                .map(([method]) => method)
        ).toEqual(['addGamelogJoinLeaveBulk']);
    });

    it('gives every event entry that returns a row a set: the five feed writers and the eight game-log writers', () => {
        const events = Object.entries(DB_MANIFEST).filter(([, entry]) => entry.class === 'event' && entry.returnsRow);
        expect(events.length).toBe(13);
        expect(events.filter(([, entry]) => !entry.set)).toEqual([]);
    });
});

describe('the writes a line of the game log reaches', () => {
    // Every row the server now writes from a desktop's device channel: a client may not write them.
    const LINE_WRITERS = [
        'addGamelogLocationToDatabase',
        'addGamelogJoinLeaveToDatabase',
        'addGamelogJoinLeaveBulk',
        'addGamelogPortalSpawnToDatabase',
        'addGamelogVideoPlayToDatabase',
        'addGamelogResourceLoadToDatabase',
        'addGamelogEventToDatabase',
        'addGamelogExternalToDatabase',
        'updateGamelogLocationTimeToDatabase',
        'updateGamelogVideoPlayName',
        'addAvatarTimeSpent',
        'recordNotificationDelivery',
        'addNotificationToDatabase'
    ];

    it.each(LINE_WRITERS)('classes %s as event, refused from a client', (method) => {
        expect(DB_MANIFEST[method].class).toBe('event');
        expect(classifyDbCall(method, [{ type: 'invite' }])).toBe('refuse');
        expect(DB_CLIENT_METHODS).not.toContain(method);
    });

    it('forwards only the crash-relaunch writer as a line of the device channel', () => {
        expect(
            Object.entries(DB_MANIFEST)
                .filter(([, entry]) => entry.forwardAsLine)
                .map(([method]) => method)
        ).toEqual(['addGamelogEventToDatabase']);
    });

    it('keeps the bulk join/leave writer answering an empty list', () => {
        expect(DB_MANIFEST.addGamelogJoinLeaveBulk.empty).toBe('emptyArray');
    });
});

describe('classifyDbCall', () => {
    it.each(FRIEND_LOG_TYPES_DERIVED)('drops a client friend-log %s entry', (type) => {
        expect(classifyDbCall('addFriendLogHistory', [{ type }])).toBe('drop');
    });

    it.each(FRIEND_LOG_TYPES_FROM_CLIENT)('writes a client friend-log %s entry', (type) => {
        expect(classifyDbCall('addFriendLogHistory', [{ type }])).toBe('call');
    });

    it.each([[{ type: 'Invented' }], [{}], [null], ['Friend'], [{ type: 7 }]])(
        'refuses a friend-log entry of no known type (%j)',
        (entry) => {
            expect(classifyDbCall('addFriendLogHistory', [entry])).toBe('refuse');
        }
    );

    it('refuses event and server calls and unknown names, and runs the rest', () => {
        expect(classifyDbCall('setUserProfile', [{}])).toBe('refuse');
        expect(classifyDbCall('addGPSToDatabase', [{}])).toBe('refuse');
        expect(classifyDbCall('begin', [])).toBe('refuse');
        expect(classifyDbCall('notAMethod', [])).toBe('refuse');
        expect(classifyDbCall('constructor', [])).toBe('refuse');
        expect(classifyDbCall('vacuum', [])).toBe('call');
        expect(classifyDbCall('setUserMemo', [{}])).toBe('call');
        expect(classifyDbCall('getUserMemo', [])).toBe('call');
    });

    it('lists no event or server method for clients, and keeps the by-argument ones', () => {
        expect(DB_CLIENT_METHODS).not.toContain('setUserProfile');
        expect(DB_CLIENT_METHODS).not.toContain('addGPSToDatabase');
        expect(DB_CLIENT_METHODS).not.toContain('begin');
        expect(DB_CLIENT_METHODS).toContain('addFriendLogHistory');
        expect(DB_CLIENT_METHODS).not.toContain('addGamelogLocationToDatabase');
    });
});

describe('the gateway wraps user writes from the manifest', () => {
    it('wraps every user entry but the ones feed-dedup and maintenance own, and nothing else', () => {
        for (const [method, entry] of Object.entries(DB_MANIFEST)) {
            expect(isWrappedUserWrite(method), method).toBe(entry.class === 'user' && !NEVER_WRAPPED.has(method));
        }
        for (const method of ['vacuum', 'optimize', ...FEED_DEDUP_METHODS]) {
            expect(isWrappedUserWrite(method)).toBe(false);
        }
        expect(isWrappedUserWrite('addFriendToLocalFavorites')).toBe(true);
        expect(isWrappedUserWrite('initUserTables')).toBe(true);
        expect(isWrappedUserWrite('addGamelogLocationToDatabase')).toBe(false);
        expect(isWrappedUserWrite('getFriendLogCurrent')).toBe(false);
        expect(isWrappedUserWrite('notAMethod')).toBe(false);
    });
});

describe('argument checks named by the manifest', () => {
    it('names a check on each method whose arguments reach SQL text', () => {
        expect(
            Object.fromEntries(
                Object.entries(DB_MANIFEST)
                    .filter(([, entry]) => entry.check)
                    .map(([method, entry]) => [method, entry.check])
            )
        ).toEqual({
            initUserTables: 'initUserTables',
            getAllUserStats: 'getAllUserStats',
            setFriendLogCurrentArray: 'setFriendLogCurrentArray',
            getAvatarHistory: 'getAvatarHistory',
            deleteGameLogInstance: 'deleteGameLogInstance'
        });
    });

    const SIGNED_IN = 'usr_11111111-2222-3333-4444-555555555555';

    function recordingHandle() {
        const calls: string[] = [];
        const database = Object.fromEntries(
            ['initUserTables', 'getAllUserStats', 'setFriendLogCurrentArray', 'getAvatarHistory'].map((name) => [
                name,
                async () => void calls.push(name)
            ])
        );
        return { calls, handle: { database, configRepository: {} } as any };
    }

    it.each([
        ['initUserTables', ['configs /*'], { ok: true, result: null }],
        ['getAllUserStats', [["x' OR 1=1 --"], ['name']], { ok: false }],
        ['getAvatarHistory', ['usr_x UNION SELECT', 10], { ok: false }],
        ['setFriendLogCurrentArray', [[{ userId: SIGNED_IN, friendNumber: '1) --' }]], { ok: false }]
    ])('%s with a bad argument is refused or made a no-op over RPC', async (method, args, reply) => {
        globalThis.WebApi = { Execute: async () => ({ Item1: 401, Item2: '{}' }) };
        try {
            const { calls, handle: recording } = recordingHandle();
            const result = await dispatchRpc(
                recording,
                { target: 'db', method, args },
                { getCurrentUser: () => ({ id: SIGNED_IN }) }
            );
            expect(result).toMatchObject(reply);
            expect(calls).toEqual([]);
        } finally {
            delete globalThis.WebApi;
        }
    });
});
