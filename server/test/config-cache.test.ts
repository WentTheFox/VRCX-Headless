/**
 * The clients' config cache (`shared/link/config-cache.ts`): its typed reads
 * give what upstream's `ConfigRepository` gives for the same stored string,
 * and every change to it obeys the version rule. The parity property fails at
 * an upstream sync that changes a getter's rule. Seeded, so a failure
 * reproduces.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => new Map<string, string | null>());
vi.mock('../../vrcx/src/services/sqlite.js', () => ({
    default: {
        async execute(callback: (row: unknown[]) => void, _sql: string, args: Record<string, string>) {
            if (stored.has(args['@key'])) {
                callback([stored.get(args['@key'])]);
            }
        },
        async executeNonQuery() {}
    }
}));

import { ConfigRepository } from '../../vrcx/src/services/config.js';
import { ConfigCache, TYPED_READS } from '../../shared/link/config-cache.ts';
import { storedFormOf } from '../../shared/protocol/config-stored-form.ts';

function random(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Stored strings that sit on each getter's edges, and random ones beside them. */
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

const CHARS = 'ab01.-e{}[]",: tfrueln';

function randomStored(next: () => number): string | null {
    if (next() < 0.6) {
        return EDGES[Math.floor(next() * EDGES.length)];
    }
    const length = Math.floor(next() * 12);
    let text = '';
    for (let i = 0; i < length; i += 1) {
        text += CHARS[Math.floor(next() * CHARS.length)];
    }
    return text;
}

const CASES = 1500;

describe('typed reads', () => {
    beforeEach(() => stored.clear());

    it(`give what upstream's ConfigRepository gives, over ${CASES} seeded cases`, async () => {
        const upstream = new ConfigRepository();
        const next = random(20261210);
        const methods = Object.keys(TYPED_READS);
        for (let i = 0; i < CASES; i += 1) {
            const value = randomStored(next);
            const defaultValue = DEFAULTS[Math.floor(next() * DEFAULTS.length)];
            const method = methods[Math.floor(next() * methods.length)];
            stored.set('config:k', value);
            // oxlint-disable-next-line no-await-in-loop -- one case at a time, against the one stored value
            const expected = await upstream[method]('k', defaultValue);
            const cache = new ConfigCache();
            cache.loadSnapshot({ keys: value === null ? {} : { k: { value, version: 1 } } });
            const actual = cache.read(method, 'K', defaultValue);
            expect(actual, `${method}(${JSON.stringify(value)}, ${JSON.stringify(defaultValue)})`).toEqual({
                hit: true,
                value: expected
            });
        }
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
        cache.startSnapshot();
        cache.beginWrite('a', 'two');
        cache.recordWrite('a', 'two', 2);
        cache.loadSnapshot({ keys: { a: { value: 'one', version: 1 } } }, { replace: true });
        expect(cache.read('getString', 'a', null)).toEqual({ hit: true, value: 'two' });
        expect(cache.versionOf('a')).toBe(2);
    });
});

describe('recordWrite', () => {
    it.each([
        ['setString', 'text', 'getString', 'text'],
        ['setBool', true, 'getString', 'true'],
        ['setBool', 0, 'getString', 'false'],
        ['setInt', 5, 'getString', '5'],
        ['setFloat', 0.25, 'getFloat', 0.25],
        ['setObject', { a: [1] }, 'getString', '{"a":[1]}'],
        ['setArray', ['x'], 'getArray', ['x']]
    ])('stores what %s(%j) would store', async (setter, value, getter, expected) => {
        stored.clear();
        const upstream = new ConfigRepository();
        const cache = new ConfigCache();
        const form = storedFormOf(setter, value);
        cache.recordWrite('VRCX_X', form, 1);
        stored.set('config:vrcx_x', form);
        expect(cache.read(getter, 'vrcx_x', null)).toEqual({ hit: true, value: expected });
        expect(await upstream[getter]('vrcx_x', null)).toEqual(expected);
    });

    it('is read back under another letter case', () => {
        const cache = new ConfigCache();
        cache.recordWrite('VRCX_X', 'v', 1);
        expect(cache.read('getString', 'vrcx_x', null)).toEqual({ hit: true, value: 'v' });
    });
});
