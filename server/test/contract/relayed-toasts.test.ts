/**
 * Each toast the server relays to clients as a notice
 * (`server/src/commit/notices.ts`) still matches the text upstream raises
 * where the server acts on the user's behalf. Upstream rewording one would
 * otherwise leave that toast on the server, unseen; this fails at the sync
 * instead.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { RELAYED_TOASTS } from '../../src/commit/notices.ts';
import { UPSTREAM_SRC } from './scan.ts';

/** Where upstream raises each relayed toast. */
const SOURCES = ['stores/notification/index.js', 'coordinators/userCoordinator.js', 'stores/gallery.js'];

/**
 * The toast texts in a file: each template literal or string assigned to
 * `text` beside a `toast.<level>(text)` call, with every `${…}` read as `X`.
 */
function toastTexts(file: string): string[] {
    const source = readFileSync(path.join(UPSTREAM_SRC, file), 'utf8');
    if (!/toast\.\w+\(text\)/.test(source)) {
        return [];
    }
    return [...source.matchAll(/const text = (`[^`]*`|'[^']*')/g)].map((match) =>
        match[1].slice(1, -1).replaceAll(/\$\{[^}]*\}/g, 'X')
    );
}

describe('relayed toasts', () => {
    const texts = SOURCES.flatMap(toastTexts);

    it('finds toast texts in upstream', () => {
        expect(texts.length).toBeGreaterThanOrEqual(RELAYED_TOASTS.length);
    });

    it.each(RELAYED_TOASTS.map((pattern) => [String(pattern), pattern] as const))(
        '%s matches a toast upstream raises',
        (_name, pattern) => {
            expect(texts.filter((text) => pattern.test(text))).not.toEqual([]);
        }
    );
});
