import { afterEach, describe, expect, it } from 'vitest';

import { isResyncing, setResyncing } from '../resyncState.js';

describe('resyncState', () => {
    afterEach(() => setResyncing(false));

    it('is not resyncing by default', () => {
        expect(isResyncing()).toBe(false);
    });

    it('reports the flag once set', () => {
        setResyncing(true);
        expect(isResyncing()).toBe(true);
    });

    it('clears the flag', () => {
        setResyncing(true);
        setResyncing(false);
        expect(isResyncing()).toBe(false);
    });
});
