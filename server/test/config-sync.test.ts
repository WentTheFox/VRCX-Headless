/**
 * The writer's client id (`X-Vrcx-Client`), which a published `config`
 * message carries so the writer can skip its own write. Publishing is
 * covered by `config-message.test.ts`.
 */
import { describe, expect, it } from 'vitest';

import { normalizeClientId } from '../src/config-sync.ts';

describe('normalizeClientId', () => {
    it('accepts ids that are safe to compare and rejects the rest', () => {
        expect(normalizeClientId('3f2b8c1e-aaaa-bbbb-cccc-123456789012')).not.toBeNull();
        expect(normalizeClientId('short')).toBeNull();
        expect(normalizeClientId('has spaces in it!')).toBeNull();
        expect(normalizeClientId(undefined)).toBeNull();
    });
});
