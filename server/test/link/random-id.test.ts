/**
 * Why: a browser gives `crypto.randomUUID` only to a secure page, and a server opened
 * over plain HTTP on its LAN address is not one, so the web client's first RPC threw
 * "globalThis.crypto.randomUUID is not a function" and the app never loaded.
 * Expected: request ids are made without it, and the default RPC id never calls it.
 */
import { describe, expect, test } from 'vitest';

import { randomId } from '../../../shared/link/random-id.ts';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('randomId', () => {
    test('makes a version 4 UUID from getRandomValues when randomUUID is missing, as on a plain-HTTP page', () => {
        const insecure = { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) };
        const ids = new Set(Array.from({ length: 200 }, () => randomId(insecure)));
        expect(ids.size).toBe(200);
        for (const id of ids) {
            expect(id).toMatch(UUID_V4);
        }
    });

    test('uses randomUUID where the page has it', () => {
        expect(
            randomId({
                getRandomValues: <T extends ArrayBufferView | null>(array: T) => array,
                randomUUID: () => 'from-randomUUID'
            })
        ).toBe('from-randomUUID');
    });
});
