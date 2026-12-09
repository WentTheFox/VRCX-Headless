import { describe, expect, it } from 'vitest';

import { buildServerVersion } from '../../src/globals.ts';
import { CLOSE_CODES, compareMajorMinor, parseMajorMinor, PROTOCOL } from '../../../shared/protocol/version.ts';

describe('parseMajorMinor', () => {
    it.each([
        ['20261114.10.0', '20261114.10'],
        ['20261114.10', '20261114.10'],
        ['20261114.3.12-rc.1', '20261114.3'],
        [buildServerVersion('18.4', '2026.11.14'), '20261114.18']
    ])('%s gives %s', (version, expected) => {
        expect(parseMajorMinor(version)).toBe(expected);
    });

    it.each(['', 'test', '20261114', 'v20261114.1.0', '20261114.x.0'])('refuses %j', (version) => {
        expect(parseMajorMinor(version)).toBeNull();
    });
});

describe('compareMajorMinor', () => {
    it('orders the minor numerically, not as text', () => {
        expect(compareMajorMinor('20261114.9', '20261114.10')).toBeLessThan(0);
        expect(compareMajorMinor('20261114.10', '20261114.9')).toBeGreaterThan(0);
    });

    it('orders by the major first', () => {
        expect(compareMajorMinor('20261114.30', '20261201.1')).toBeLessThan(0);
        expect(compareMajorMinor('20261201.1', '20261114.30')).toBeGreaterThan(0);
    });

    it('calls equal versions equal', () => {
        expect(compareMajorMinor('20261114.10', '20261114.10')).toBe(0);
    });

    it('sorts a malformed version before every real one', () => {
        expect(compareMajorMinor('test', '20261114.1')).toBeLessThan(0);
        expect(compareMajorMinor('20261114.1', 'test')).toBeGreaterThan(0);
        expect(compareMajorMinor('test', 'other')).toBe(0);
    });
});

describe('protocol constants', () => {
    it('is protocol 2, raised when observed objects replaced the resync message', () => {
        expect(PROTOCOL).toBe(2);
    });

    it('keeps every close code distinct and in the application range', () => {
        const codes = Object.values(CLOSE_CODES);
        expect(new Set(codes).size).toBe(codes.length);
        for (const code of codes) {
            expect(code).toBeGreaterThanOrEqual(4000);
            expect(code).toBeLessThan(5000);
        }
        expect(CLOSE_CODES.protocol).toBe(4002);
    });
});
