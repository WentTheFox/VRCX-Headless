/**
 * The clients' config cache (`shared/link/config-cache.ts`): its typed reads
 * give what upstream's `ConfigRepository` gives for the same stored string,
 * what it stores for a write is what upstream's setter stores, and every
 * change to it obeys the version rule. The parity checks run upstream's own
 * getters and setters, so they fail at an upstream sync that changes either.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map<string, string | null>());
vi.mock('../../vrcx-patched/src/services/sqlite.js', () => ({
    default: {
        async execute(callback: (row: unknown[]) => void, _sql: string, args: Record<string, string>) {
            if (stored.has(args['@key'])) {
                callback([stored.get(args['@key'])]);
            }
        },
        // Upstream's setters store through here: kept, so a test can compare what they stored.
        async executeNonQuery(sql: string, args: Record<string, string>) {
            if (sql.startsWith('INSERT OR REPLACE INTO configs')) {
                stored.set(args['@key'], args['@value']);
            }
        }
    }
}));

import { ConfigRepository } from '../../vrcx-patched/src/services/config.js';
import { ConfigCache, TYPED_READS } from '../../shared/link/config-cache.ts';
import { storedFormOf } from '../../shared/protocol/config-stored-form.ts';

/** Stored strings that sit on each getter's edges. */
const EDGES: (string | null)[] = [
    null,
    'undefined',
    'null',
    '',
    ' ',
    'true',
    'false',
    'TRUE',
    '0',
    '-3',
    '07',
    '1.5',
    '.5',
    '1e3',
    ' 42 ',
    '12abc',
    'abc',
    'NaN',
    'Infinity',
    '{"a":1}',
    '{"a":',
    '[1,"b",{"c":null}]',
    '[]',
    '{}',
    '"text"',
    '123456789012345678901234567890'
];

const DEFAULTS: unknown[] = [null, '', 'fallback', 0, 3.5, false, true, [], ['d'], {}, { d: 1 }];

// Every getter, edge and default: a getter rule that depends on the default's type for one stored form is
// reached. Fails at an upstream sync that changes a getter's rule.
describe('typed reads', () => {
    beforeEach(() => stored.clear());

    it("give what upstream's ConfigRepository gives, for every edge, default and getter", async () => {
        const upstream = new ConfigRepository();
        let cases = 0;
        for (const method of Object.keys(TYPED_READS)) {
            for (const value of EDGES) {
                const cache = new ConfigCache();
                cache.loadSnapshot({ keys: value === null ? {} : { k: { value, version: 1 } } });
                stored.clear();
                if (value !== null) {
                    stored.set('config:k', value);
                }
                for (const defaultValue of DEFAULTS) {
                    // oxlint-disable-next-line no-await-in-loop -- one case at a time, against the one stored value
                    const expected = await upstream[method]('k', defaultValue);
                    const actual = cache.read(method, 'K', defaultValue);
                    expect(actual, `${method}(${JSON.stringify(value)}, ${JSON.stringify(defaultValue)})`).toEqual({
                        hit: true,
                        value: expected
                    });
                    cases += 1;
                }
            }
        }
        expect(cases).toBe(6 * EDGES.length * DEFAULTS.length);
    });
});

describe('version rule', () => {
    it('keeps a newer cached value over an older snapshot entry', () => {
        const cache = new ConfigCache();
        cache.applyConfigMessage('VRCX_a', false, true, 'newer', 5);
        cache.loadSnapshot({ keys: { vrcx_a: { value: 'older', version: 4 } } });
        expect(cache.read('getString', 'vrcx_a', null)).toEqual({ hit: true, value: 'newer' });
        cache.loadSnapshot({ keys: { vrcx_a: { value: 'newest', version: 6 } } });
        expect(cache.read('getString', 'vrcx_a', null)).toEqual({ hit: true, value: 'newest' });
    });

    it('leaves a key this client is writing alone, whatever the snapshot says', () => {
        const cache = new ConfigCache();
        cache.beginWrite('VRCX_a', 'mine');
        cache.loadSnapshot({ keys: { vrcx_a: { value: 'theirs', version: 9 } } });
        expect(cache.read('getString', 'vrcx_a', null)).toEqual({ hit: true, value: 'mine' });
        cache.recordWrite('VRCX_a', 'mine', 10);
        expect(cache.versionOf('vrcx_a')).toBe(10);
    });

    it('keeps a newer change heard while a write was on its way', () => {
        const cache = new ConfigCache();
        cache.beginWrite('VRCX_a', 'mine');
        cache.applyConfigMessage('VRCX_a', false, true, 'theirs', 3);
        cache.recordWrite('VRCX_a', 'mine', 2);
        expect(cache.read('getString', 'vrcx_a', null)).toEqual({ hit: true, value: 'theirs' });
    });

    it('lets a tombstone clear an older cached value, and not a newer one', () => {
        const cache = new ConfigCache();
        cache.applyConfigMessage('a', false, true, 'old', 1);
        cache.applyConfigMessage('b', false, true, 'new', 5);
        const changes = cache.loadSnapshot({
            keys: { a: { removed: true, version: 2 }, b: { removed: true, version: 4 } }
        });
        expect(changes).toEqual([{ key: 'a', removed: true }]);
        expect(cache.read('getString', 'a', 'none')).toEqual({ hit: true, value: 'none' });
        expect(cache.read('getString', 'b', 'none')).toEqual({ hit: true, value: 'new' });
    });

    it('reads a key no snapshot listed as missing, unless it holds a version for it', () => {
        const cache = new ConfigCache();
        expect(cache.read('getString', 'a', 'd')).toEqual({ hit: false });
        cache.setLocal('unversioned', 'x');
        cache.applyConfigMessage('versioned', false, true, 'y', 3);
        cache.loadSnapshot({ keys: {} });
        expect(cache.read('getString', 'a', 'd')).toEqual({ hit: true, value: 'd' });
        expect(cache.read('getString', 'unversioned', 'd')).toEqual({ hit: true, value: 'd' });
        expect(cache.read('getString', 'versioned', 'd')).toEqual({ hit: true, value: 'y' });
        expect(cache.versionOf('a')).toBe(0);
    });

    it('applies a message without a version in the order it came', () => {
        const cache = new ConfigCache();
        cache.applyConfigMessage('a', false, true, 'one', 2);
        expect(cache.applyConfigMessage('a', false, true, 'two')).toBe(true);
        expect(cache.read('getString', 'a', null)).toEqual({ hit: true, value: 'two' });
        expect(cache.versionOf('a')).toBe(2);
    });

    it('misses a value over the inline limit, the saved logins and a key too long for the snapshot', () => {
        const cache = new ConfigCache();
        cache.loadSnapshot({ keys: { big: { version: 1 }, savedcredentials: { value: '{}', version: 1 } } });
        expect(cache.read('getString', 'big', null)).toEqual({ hit: false });
        expect(cache.read('getString', 'savedCredentials', null)).toEqual({ hit: false });
        expect(cache.read('getString', 'k'.repeat(257), null)).toEqual({ hit: false });
    });
});

// A resync's snapshot is taken while the link holds every incoming `config` message, so it is the server's
// whole state at one point. After a database import or a restored backup the server's versions start again
// lower than the ones this client held; a resync must still show the new database's settings, not keep the
// old ones until the page is reloaded.
describe('a snapshot that replaces', () => {
    it("takes the server's value and version even when lower than the held ones, and clears unlisted keys", () => {
        const cache = new ConfigCache();
        cache.loadSnapshot({ keys: { a: { value: 'old a', version: 7 }, b: { value: 'old b', version: 4 } } });
        const changes = cache.loadSnapshot({ keys: { a: { value: 'new a', version: 0 } } }, { replace: true });
        expect(cache.read('getString', 'a', null)).toEqual({ hit: true, value: 'new a' });
        expect(cache.versionOf('a')).toBe(0);
        expect(cache.read('getString', 'b', 'none')).toEqual({ hit: true, value: 'none' });
        expect(cache.versionOf('b')).toBe(0);
        expect(changes).toEqual([
            { key: 'a', removed: false, value: 'new a' },
            { key: 'b', removed: true }
        ]);
        // The new database's later changes are then applied as they come.
        expect(cache.applyConfigMessage('b', false, true, 'later', 1)).toBe(true);
        expect(cache.read('getString', 'b', null)).toEqual({ hit: true, value: 'later' });
    });

    it('leaves a key alone whose write began while the snapshot was on its way, though its reply came first', () => {
        const cache = new ConfigCache();
        cache.loadSnapshot({ keys: { a: { value: 'one', version: 1 } } });
        const written = cache.startSnapshot();
        cache.beginWrite('a', 'two');
        cache.recordWrite('a', 'two', 2);
        cache.loadSnapshot({ keys: { a: { value: 'one', version: 1 } } }, { replace: true, written });
        expect(cache.read('getString', 'a', null)).toEqual({ hit: true, value: 'two' });
        expect(cache.versionOf('a')).toBe(2);
    });
});

describe('recordWrite', () => {
    // The server stores every client write as `storedFormOf` gives it, over upstream's setString, and the
    // clients' cache holds the same string; upstream's other setters never run. This runs them: if a sync changes
    // what a setter stores, the fork's table must change with it.
    it.each([
        ['setString', 'text'],
        ['setString', 12],
        ['setString', null],
        ['setString', undefined],
        ['setBool', true],
        ['setBool', 0],
        ['setBool', 'false'],
        ['setInt', 5],
        ['setInt', 1.7],
        ['setInt', '08'],
        ['setFloat', 0.25],
        ['setFloat', Number.NaN],
        ['setObject', { a: [1] }],
        ['setObject', null],
        ['setObject', undefined],
        ['setArray', ['x']],
        ['setArray', []]
    ])("stores what upstream's %s(%j) stores", async (setter, value) => {
        stored.clear();
        const upstream = new ConfigRepository();
        await upstream[setter]('VRCX_X', value);
        expect(storedFormOf(setter, value)).toBe(stored.get('config:vrcx_x'));
        const cache = new ConfigCache();
        cache.recordWrite('VRCX_X', storedFormOf(setter, value), 1);
        expect(cache.read('getString', 'vrcx_x', null)).toEqual({
            hit: true,
            value: await upstream.getString('vrcx_x', null)
        });
    });

    it('is read back under another letter case', () => {
        const cache = new ConfigCache();
        cache.recordWrite('VRCX_X', 'v', 1);
        expect(cache.read('getString', 'vrcx_x', null)).toEqual({ hit: true, value: 'v' });
    });
});
