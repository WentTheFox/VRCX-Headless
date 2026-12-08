import { describe, expect, test } from 'vitest';

import {
    combineChangelogs,
    compareVersions,
    newerThan,
    newestVersion,
    nextSeenVersion,
    parseChangelog
} from '../forkChangelog';

const fork = `# Changelog

Fork-only changes, newest first.

## v20261114.16.0 (2026-12-08)

### Requires a server redeploy

- B

## v20261114.15.0 (2026-12-07)

- A
`;

const upstream =
    '# VRCX upstream changelog\r\n\r\n## v2026.11.14 (2026-11-15)\r\n\r\n### Additions\r\n- Y\r\n\r\n## v2026.09.16 (2026-09-16)\r\n\r\n- X\r\n';

describe('forkChangelog', () => {
    test('parses sections and keeps sub-headings in the body', () => {
        expect(parseChangelog(fork, 'fork')).toEqual([
            {
                source: 'fork',
                version: '20261114.16.0',
                date: '2026-12-08',
                body: '### Requires a server redeploy\n\n- B'
            },
            { source: 'fork', version: '20261114.15.0', date: '2026-12-07', body: '- A' }
        ]);
        expect(parseChangelog(upstream, 'upstream').map((e) => [e.version, e.body])).toEqual([
            ['2026.11.14', '### Additions\n- Y'],
            ['2026.09.16', '- X']
        ]);
        expect(parseChangelog('', 'fork')).toEqual([]);
    });

    test('compares versions part by part as numbers', () => {
        expect(compareVersions('20261114.10.0', '20261114.9.0')).toBeGreaterThan(0);
        expect(compareVersions('v2026.11.14', '2026.11.14')).toBe(0);
        expect(compareVersions('', '2026.01.01')).toBeLessThan(0);
    });

    test('finds the newest version and the entries after a seen one', () => {
        const entries = parseChangelog(fork, 'fork');
        expect(newestVersion(entries)).toBe('20261114.16.0');
        expect(newestVersion([])).toBe('');
        expect(newerThan(entries, '20261114.15.0').map((e) => e.version)).toEqual(['20261114.16.0']);
        expect(newerThan(entries, '')).toHaveLength(2);
    });

    test('merges both lists by date, fork first on the same day', () => {
        const sameDay = [{ source: 'upstream', version: '2026.12.08', date: '2026-12-08', body: '' }];
        const merged = combineChangelogs(parseChangelog(fork, 'fork'), [
            ...parseChangelog(upstream, 'upstream'),
            ...sameDay
        ]);
        expect(merged.map((e) => `${e.source}:${e.version}`)).toEqual([
            'fork:20261114.16.0',
            'upstream:2026.12.08',
            'fork:20261114.15.0',
            'upstream:2026.11.14',
            'upstream:2026.09.16'
        ]);
    });

    test('never moves the seen version backwards', () => {
        expect(nextSeenVersion('', '20261114.16.0')).toBe('20261114.16.0');
        expect(nextSeenVersion('20261114.15.0', '20261114.16.0')).toBe('20261114.16.0');
        expect(nextSeenVersion('20261114.17.0', '20261114.16.0')).toBe('20261114.17.0');
    });
});
