/**
 * The RPC codec: a `Map`, a `Set` or an `undefined` in an array survives the
 * wire, which plain JSON loses. Checked on hand-picked cases and on random
 * values from a seeded generator, so a failure reproduces from its seed.
 */
import { describe, expect, it } from 'vitest';

import { decodeRpcValue, encodeRpcValue, rpcReplacer } from '../../../shared/protocol/codec.ts';

describe('codec', () => {
    it('round-trips Map, Set and undefined, nested', () => {
        const value = [
            undefined,
            new Map([['a', new Set([1, undefined])]]),
            { list: [undefined, null], skipped: undefined }
        ];
        const decoded = decodeRpcValue(JSON.parse(JSON.stringify(encodeRpcValue(value))));
        expect(decoded).toHaveLength(3);
        expect(decoded[0]).toBeUndefined();
        expect(decoded[1]).toBeInstanceOf(Map);
        expect([...decoded[1].get('a')]).toEqual([1, undefined]);
        expect(decoded[2].list).toEqual([undefined, null]);
        expect('skipped' in decoded[2]).toBe(false);
    });

    it('leaves untagged data alone', () => {
        const value = { __rpcType: 'undefined', other: 1 };
        expect(decodeRpcValue(value)).toEqual(value);
        expect(decodeRpcValue([null, 'x', 3])).toEqual([null, 'x', 3]);
    });

    it('encodes a bare undefined', () => {
        expect(decodeRpcValue(JSON.parse(JSON.stringify(encodeRpcValue(undefined))))).toBeUndefined();
    });
});

/** Mulberry32: small, seeded and good enough to vary test values. */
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

const KEYS = ['a', 'b', 'userId', 'list', 'x y', 'ü', '0'];

/**
 * A JSON value with `Map`, `Set` and `undefined`-in-array nodes. Never an
 * `undefined` object property (JSON drops it by design), never `-0` (JSON
 * writes it as `0`), and never the codec's own tag key.
 */
function arbitrary(next: () => number, depth: number): unknown {
    const pick = Math.floor(next() * (depth > 0 ? 10 : 5));
    const leaf = () => arbitrary(next, 0);
    const children = <T>(make: () => T): T[] => Array.from({ length: Math.floor(next() * 4) }, make);
    const child = () => arbitrary(next, depth - 1);
    switch (pick) {
        case 0:
            return null;
        case 1:
            return next() < 0.5;
        case 2:
            return Math.floor(next() * 2000) - 1000 || 1;
        case 3:
            return KEYS[Math.floor(next() * KEYS.length)] + String(Math.floor(next() * 10));
        case 4:
            return Math.round(next() * 1e6) / 100 || 0.5;
        case 5:
            return children(() => (next() < 0.25 ? undefined : child()));
        case 6:
            return Object.fromEntries(
                children((): [string, unknown] => [KEYS[Math.floor(next() * KEYS.length)] ?? 'a', child()])
            );
        case 7:
            return new Map(children((): [unknown, unknown] => [next() < 0.5 ? leaf() : child(), child()]));
        case 8:
            return new Set(children(leaf));
        default:
            return [undefined, child()];
    }
}

describe('codec property', () => {
    const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

    it.each(SEEDS)('seed %i survives the replacer and the encoder', (seed) => {
        const value = arbitrary(random(seed), 4);
        expect(decodeRpcValue(JSON.parse(JSON.stringify(value, rpcReplacer)))).toStrictEqual(value);
        expect(decodeRpcValue(encodeRpcValue(value))).toStrictEqual(value);
    });

    it('generates every kind of node it means to', () => {
        const seen = new Set<string>();
        const visit = (value: unknown) => {
            if (value instanceof Map) {
                seen.add('Map');
                value.forEach((v, k) => (visit(k), visit(v)));
            } else if (value instanceof Set) {
                seen.add('Set');
                value.forEach(visit);
            } else if (Array.isArray(value)) {
                if (value.includes(undefined)) {
                    seen.add('undefined in array');
                }
                value.forEach(visit);
            } else if (value && typeof value === 'object') {
                seen.add('object');
                Object.values(value).forEach(visit);
            }
        };
        SEEDS.forEach((seed) => visit(arbitrary(random(seed), 4)));
        expect([...seen].toSorted()).toEqual(['Map', 'Set', 'object', 'undefined in array']);
    });
});
