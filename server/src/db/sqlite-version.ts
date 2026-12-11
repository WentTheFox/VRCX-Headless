/**
 * The oldest SQLite the server runs on.
 *
 * SQLite releases before 3.51.3 can corrupt a WAL database when two
 * connections to it write and checkpoint at the same time, and the server
 * always risks that: a short CLI command (`migrate`, `query`, ...) beside a
 * running `serve` is already a second connection to the file. The SQLite
 * comes bundled with Node, so the floor is really a floor on Node: 24.15.0
 * is the first Node 24 to bundle 3.51.3, which is why `engines` says
 * `>=24.15.0` (`package.json`, `server/package.json`).
 */
export const MIN_SQLITE_VERSION = '3.51.3';

/** `3.51.3` -> `[3, 51, 3]`; a missing or non-numeric part counts as 0. */
function parseVersion(version: string): number[] {
    return version.split('.').map((part) => {
        const value = Number.parseInt(part, 10);
        return Number.isFinite(value) ? value : 0;
    });
}

/** Negative when `a` is older than `b`, 0 when equal, positive when newer. Part by part, as numbers. */
export function compareVersions(a: string, b: string): number {
    const left = parseVersion(a);
    const right = parseVersion(b);
    for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        const difference = (left[index] ?? 0) - (right[index] ?? 0);
        if (difference !== 0) {
            return difference;
        }
    }
    return 0;
}

/**
 * Refuses to go on when the bundled SQLite is older than
 * {@link MIN_SQLITE_VERSION}. Called before anything opens the database.
 */
export function assertSqliteVersion(version: string | undefined = process.versions.sqlite) {
    if (!version || compareVersions(version, MIN_SQLITE_VERSION) < 0) {
        throw new Error(
            `This Node bundles SQLite ${version || '(none)'}, but the server needs SQLite ${MIN_SQLITE_VERSION} or ` +
                `later to share a WAL database safely between connections. Upgrade Node to 24.15.0 or later.`
        );
    }
}
