import { describe, expect, it } from 'vitest';

import { DERIVED_STILL_RAW, DERIVED_TYPES, RAW_TYPES, relayPolicy } from '../../../shared/protocol/relay-policy.ts';

describe('relay policy', () => {
    it('relays raw types, and derives notifications on the server', () => {
        expect(relayPolicy('friend-online')).toBe('raw');
        expect(relayPolicy('notification')).toBe('derived');
    });

    it('answers unknown for a type on no list', () => {
        expect(relayPolicy('brand-new-type')).toBe('unknown');
    });

    it('keeps the lists apart', () => {
        const raw: readonly string[] = RAW_TYPES;
        expect(DERIVED_TYPES.filter((type) => raw.includes(type))).toEqual([]);
        expect(DERIVED_STILL_RAW.every((type) => (DERIVED_TYPES as readonly string[]).includes(type))).toBe(true);
    });
});
