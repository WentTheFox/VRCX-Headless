import { describe, expect, it } from 'vitest';

import {
    HEADER,
    normalizeBody,
    parseBaseVersion,
    renderUpstreamChangelog
} from '../scripts/upstream-changelog.js';

const release = (tag, body, extra = {}) => ({
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: `${tag.slice(1).replaceAll('.', '-')}T10:00:00Z`,
    body,
    ...extra
});

describe('upstream-changelog script', () => {
    it('reads the base version from the Version file', () => {
        expect(parseBaseVersion('2026.11.14\n')).toBe('2026.11.14');
        expect(parseBaseVersion('2026.11.14-22bcd96')).toBe('2026.11.14');
        expect(parseBaseVersion('nope')).toBeNull();
    });

    it('nests release headings under the section and normalises line endings', () => {
        expect(normalizeBody('## Added\r\n- a\r\n#### Detail')).toBe('### Added\n- a\n##### Detail');
        expect(normalizeBody('### Fixes\n- b')).toBe('### Fixes\n- b');
        expect(normalizeBody('- plain')).toBe('- plain');
    });

    it('keeps stable releases up to the base version, newest first, within the limit', () => {
        const output = renderUpstreamChangelog(
            [
                release('v2026.12.20', 'too new'),
                release('v2026.09.16', '- older'),
                release('v2026.11.14', '### Additions\r\n- newest kept'),
                release('v2026.11.01', 'draft', { draft: true }),
                release('v2026.10.01', 'beta', { prerelease: true }),
                release('nightly-123', 'not a dated tag'),
                release('v2026.05.03', '- dropped by the limit')
            ],
            '2026.11.14',
            2
        );
        expect(output).toBe(
            `${HEADER}\n## v2026.11.14 (2026-11-14)\n\n### Additions\n- newest kept\n\n## v2026.09.16 (2026-09-16)\n\n- older\n`
        );
    });
});
