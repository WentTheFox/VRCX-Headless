// Fork-owned (VRCX-Headless). Parses the two bundled changelogs, the fork's
// CHANGELOG.md (written by server/scripts/release-plan.ts) and
// UPSTREAM_CHANGELOG.md (server/scripts/upstream-changelog.ts), and merges them
// into one list for ChangelogDialog.vue. Both use `## v<version> (<YYYY-MM-DD>)`
// section headings. Pure functions, no Vite-only imports: the `?raw` imports stay
// in the component.

/**
 * @typedef {'fork' | 'upstream'} ChangelogSource
 *
 * @typedef {{ source: ChangelogSource; version: string; date: string; body: string }} ChangelogEntry
 */

const SECTION = /^## v(\d+(?:\.\d+)*) \((\d{4}-\d{2}-\d{2})\)[ \t]*$/gm;

/**
 * @param {string} markdown
 * @param {ChangelogSource} source
 * @returns {ChangelogEntry[]} In file order
 */
export function parseChangelog(markdown, source) {
    const text = String(markdown ?? '').replace(/\r\n?/g, '\n');
    const headings = [...text.matchAll(SECTION)];
    return headings.map((match, index) => {
        const start = /** @type {number} */ (match.index) + match[0].length;
        const end = index + 1 < headings.length ? headings[index + 1].index : text.length;
        return { source, version: match[1], date: match[2], body: text.slice(start, end).trim() };
    });
}

/**
 * Compares dotted numeric versions (`20261114.16.0`, `2026.11.14`), each part as
 * a number. A leading `v` is ignored; an empty or missing version sorts first.
 *
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {number}
 */
export function compareVersions(a, b) {
    const parts = (v) =>
        String(v ?? '')
            .replace(/^v/, '')
            .split('.')
            .filter(Boolean)
            .map(Number);
    const left = parts(a);
    const right = parts(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
        const diff = (left[i] ?? 0) - (right[i] ?? 0);
        if (diff !== 0) {
            return diff;
        }
    }
    return 0;
}

/**
 * @param {ChangelogEntry[]} entries
 * @returns {string} The highest version, or '' for none
 */
export function newestVersion(entries) {
    return entries.reduce((best, entry) => (compareVersions(entry.version, best) > 0 ? entry.version : best), '');
}

/**
 * @param {ChangelogEntry[]} entries
 * @param {string} seen A version already shown; '' keeps everything
 * @returns {ChangelogEntry[]} Entries newer than `seen`
 */
export function newerThan(entries, seen) {
    return seen ? entries.filter((entry) => compareVersions(entry.version, seen) > 0) : entries;
}

/**
 * One list, newest first. On the same day the fork's entry comes first, since a
 * fork release is built on top of the upstream one.
 *
 * @param {ChangelogEntry[]} fork
 * @param {ChangelogEntry[]} upstream
 * @returns {ChangelogEntry[]}
 */
export function combineChangelogs(fork, upstream) {
    return [...fork, ...upstream].sort((a, b) => {
        if (a.date !== b.date) {
            return a.date < b.date ? 1 : -1;
        }
        if (a.source !== b.source) {
            return a.source === 'fork' ? -1 : 1;
        }
        return compareVersions(b.version, a.version);
    });
}

/**
 * The version to store as seen: never move backwards, since another device on
 * the same account may already run a newer build.
 *
 * @param {string} stored
 * @param {string} bundled
 * @returns {string}
 */
export function nextSeenVersion(stored, bundled) {
    return compareVersions(bundled, stored) > 0 ? bundled : stored;
}
