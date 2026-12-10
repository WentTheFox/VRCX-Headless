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

const KEYS = ['userId', 'displayName', 'created_at', 'type', 'location', 'rowId', 'x y', 'ü'];

function pick<T>(next: () => number, list: readonly T[]): T {
    return list[Math.floor(next() * list.length)];
}

/** A column value: what a row field or a scalar argument holds. */
function leaf(next: () => number): unknown {
    switch (Math.floor(next() * 5)) {
        case 0:
            return null;
        case 1:
            return next() < 0.5;
        case 2:
            return Math.floor(next() * 2000) - 1000 || 1;
        case 3:
            return Math.round(next() * 1e6) / 100 || 0.5;
        default:
            return (
                pick(next, ['usr_', 'wrld_', 'avtr_', '2026-12-09T00:00:00.000Z', 'ü ', '']) +
                String(Math.floor(next() * 10))
            );
    }
}

/** A row as the facade takes and returns it: string keys, column values, now and then a list of ids. */
function row(next: () => number): Record<string, unknown> {
    const entries = Array.from({ length: 1 + Math.floor(next() * 4) }, (): [string, unknown] => [
        pick(next, KEYS),
        next() < 0.15 ? Array.from({ length: Math.floor(next() * 3) }, () => leaf(next)) : leaf(next)
    ]);
    return Object.fromEntries(entries);
}

const ids = (next: () => number) =>
    Array.from({ length: Math.floor(next() * 4) }, () => `usr_${Math.floor(next() * 100)}`);

/**
 * One argument or result of a manifest method: a column value, a row, a list
 * of rows or of ids, the mutual graph's `Map` of id to ids or to a row, or a
 * `Set` of ids.
 */
function manifestValue(next: () => number): unknown {
    switch (Math.floor(next() * 7)) {
        case 0:
            return leaf(next);
        case 1:
            return row(next);
        case 2:
            return Array.from({ length: Math.floor(next() * 4) }, () => row(next));
        case 3:
            return ids(next);
        case 4:
            return new Map(ids(next).map((id) => [id, next() < 0.5 ? ids(next) : row(next)]));
        case 5:
            return new Set(ids(next));
        default:
            // A positional row, as a read returns it.
            return Array.from({ length: 1 + Math.floor(next() * 4) }, () => leaf(next));
    }
}

/**
 * A call's argument list, with `undefined` for a defaulted argument before
 * another (`lookupFeedDatabase(filter, vipList, undefined, excluded)`), or a
 * call's result. Never an `undefined` object property (JSON drops it by
 * design), never `-0`, and never the codec's own tag key.
 */
function arbitrary(next: () => number): unknown {
    if (next() < 0.2) {
        return manifestValue(next);
    }
    return Array.from({ length: Math.floor(next() * 5) }, () => (next() < 0.25 ? undefined : manifestValue(next)));
}

describe('codec property', () => {
    const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

    it.each(SEEDS)('seed %i survives the replacer and the encoder', (seed) => {
        const value = arbitrary(random(seed));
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
        SEEDS.forEach((seed) => visit(arbitrary(random(seed))));
        expect([...seen].toSorted()).toEqual(['Map', 'Set', 'object', 'undefined in array']);
    });
});
