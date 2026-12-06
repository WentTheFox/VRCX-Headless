/**
 * `public_user_cache`: a persistent copy of every user object VRChat has shown
 * this server, so a user the app has seen once never needs fetching again.
 *
 * Upstream keeps users in memory only (`cachedUsers`), so anyone not seen
 * since the last restart is unknown until the API is asked again. This table
 * is the server-side memory behind that:
 *
 *  - **Writes** happen at the one choke point every VRChat response passes
 *    through, the WebApi shim ({@link recordFromResponse}): `GET users/{id}`,
 *    the friends list pages and user searches. That covers fetches made by the
 *    server's own stores and by clients proxying through `/api/rpc`, mass calls
 *    included, without touching a single upstream call site.
 *  - **Reads** go through {@link resolveUser} (public API) and
 *    {@link getStoredUser} (the `usercache` RPC target the clients use).
 *
 * The stored object is the full user JSON as VRChat returned it. Nothing
 * private lives in it: `users/{id}` and friend-list entries are what any
 * friend's client sees, and `auth/user` (the account itself) is never stored.
 * Narrowing what leaves the server is the *endpoint's* job (`publicUser()` in
 * `public-api-routes.js`), not this table's.
 *
 * `resolveUser` order for the single-user public route:
 *
 *  1. the in-memory store cache (always fresh enough, kept current by the pipeline);
 *  2. this table, if the row is younger than {@link FRESH_MS};
 *  3. VRChat (`users/{id}`), then persisted here, when logged in;
 *  4. a stale row from this table if VRChat can't be reached or errors;
 *  5. otherwise `null` (the route answers 404).
 *
 * Protection for the account's rate limit: concurrent lookups of one id share
 * a single request, and a failed lookup is remembered for {@link NEGATIVE_MS}.
 *
 * Server-owned and additive, like `discord_ids`: created here, not in
 * upstream's `database/index.js`, and ignored by the desktop app. Rows written
 * by earlier versions held only a whitelist of public fields; they are still
 * valid (merged over on the next write).
 */
import sqliteService from '../../src/services/sqlite.js';
import { log } from './log.js';

export const FRESH_MS = 24 * 60 * 60 * 1000;
export const NEGATIVE_MS = 5 * 60 * 1000;

const USER_ID_RE = /^usr_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Where the app may read a stored user instead of asking VRChat (hours, not
// the public route's 24h: a stored user is a good-enough answer for rendering
// a name/avatar, and dialogs/explicit refreshes still go to the API).
const DEFAULT_STORED_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS public_user_cache (
    user_id TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    fetched_at TEXT NOT NULL
)`;
// `@rows` is a JSON array of [user_id, data]. One statement is one commit.
// `WHERE true` is what SQLite needs for an upsert fed by a SELECT (without it
// `ON CONFLICT` parses as a join constraint).
const UPSERT_BATCH = `INSERT INTO public_user_cache (user_id, data, fetched_at)
SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), @now FROM json_each(@rows) WHERE true
ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, fetched_at = excluded.fetched_at`;

/** Users read, merged and written per statement, with a yield before each. */
export const WRITE_CHUNK = 100;

/** @type {Promise<boolean> | null} */
let ready = null;
/** @type {Map<string, Promise<any>>} */
const inFlight = new Map();
/** @type {Map<string, number>} */
const failedAt = new Map();

/** @returns {number} milliseconds a stored user may be served in place of an API call */
export function storedTtlMs() {
    const configured = Number(process.env.VRCX_USER_CACHE_TTL);
    return Number.isFinite(configured) && configured > 0 ? configured * 1000 : DEFAULT_STORED_TTL_MS;
}

/** @returns {Promise<boolean>} whether the table is usable */
function ensureTable() {
    ready ??= sqliteService.executeNonQuery(CREATE_TABLE).then(
        () => true,
        (err) => {
            log.warn(`public_user_cache: unavailable (${err.message})`);
            return false;
        }
    );
    return ready;
}

/**
 * @param {string} userId
 * @returns {Promise<{ user: any; fetchedAt: number } | null>}
 */
async function readRow(userId) {
    if (!(await ensureTable())) {
        return null;
    }
    let found = null;
    try {
        await sqliteService.execute(
            (row) => {
                found = { user: JSON.parse(row[0]), fetchedAt: Date.parse(row[1]) };
            },
            'SELECT data, fetched_at FROM public_user_cache WHERE user_id = @user_id',
            { '@user_id': userId }
        );
    } catch (err) {
        log.warn(`public_user_cache: read failed for ${userId}: ${err.message}`);
    }
    return found;
}

/**
 * @param {string[]} userIds
 * @returns {Promise<Map<string, any>>} the stored users among them; a row that no longer parses counts as absent
 */
async function readUsers(userIds) {
    /** @type {Map<string, any>} */
    const found = new Map();
    await sqliteService.execute(
        (row) => {
            try {
                found.set(row[0], JSON.parse(row[1]));
            } catch {
                // overwritten by this write
            }
        },
        'SELECT user_id, data FROM public_user_cache WHERE user_id IN (SELECT value FROM json_each(@ids))',
        { '@ids': JSON.stringify(userIds) }
    );
    return found;
}

/** @type {Promise<void>} */
let writeQueue = Promise.resolve();

/**
 * Persist users, merging over what is stored: a friends-list entry is a
 * subset of `users/{id}`, and must not erase fields only the full fetch has.
 *
 * Every SQLite call is synchronous, so this must not hold the event loop: each
 * chunk of {@link WRITE_CHUNK} users is one read and one write statement (one
 * commit), with a real yield before it. It used to be one read and one
 * committed upsert per user with no yield, about a second per friends-list
 * burst at boot. Calls are queued so two overlapping writes for one user
 * cannot each merge over a stale copy.
 *
 * @param {any[]} users
 * @returns {Promise<void>}
 */
export function writeUsers(users) {
    const run = writeQueue.then(() => persistUsers(users));
    writeQueue = run.catch(() => {});
    return run;
}

/** @param {any[]} users */
async function persistUsers(users) {
    const valid = users.filter((user) => user && typeof user.id === 'string' && USER_ID_RE.test(user.id));
    if (valid.length === 0 || !(await ensureTable())) {
        return;
    }
    const now = new Date().toISOString();
    for (let start = 0; start < valid.length; start += WRITE_CHUNK) {
        await new Promise((resolve) => setImmediate(resolve));
        const chunk = valid.slice(start, start + WRITE_CHUNK);
        try {
            const stored = await readUsers(chunk.map((user) => user.id));
            /** @type {Map<string, any>} */
            const merged = new Map();
            for (const user of chunk) {
                const previous = merged.get(user.id) ?? stored.get(user.id);
                merged.set(user.id, previous ? { ...previous, ...user } : user);
            }
            await sqliteService.executeNonQuery(UPSERT_BATCH, {
                '@rows': JSON.stringify([...merged].map(([id, user]) => [id, JSON.stringify(user)])),
                '@now': now
            });
        } catch (err) {
            log.warn(`public_user_cache: failed to persist ${chunk.length} users: ${err.message}`);
        }
    }
}

/** @param {any} user */
export const writeUser = (user) => writeUsers([user]);

/**
 * Whether an API request/response pair carries users worth storing, and the
 * users in it. Only successful GETs of user-shaped endpoints qualify.
 *
 * @param {{ url?: unknown; method?: unknown }} options
 * @param {number} status
 * @param {string} body
 * @returns {any[]}
 */
export function extractUsers(options, status, body) {
    if (status !== 200 || String(options?.method ?? 'GET').toUpperCase() !== 'GET') {
        return [];
    }
    let pathname;
    try {
        pathname = new URL(String(options.url)).pathname;
    } catch {
        return [];
    }
    const path = pathname.replace(/^\/api\/1/, '');
    const single = /^\/users\/(usr_[^/]+)$/.exec(path);
    if (!single && path !== '/auth/user/friends' && path !== '/users') {
        return [];
    }
    let json;
    try {
        json = JSON.parse(body);
    } catch {
        return [];
    }
    if (single) {
        return json?.id === single[1] ? [json] : [];
    }
    return Array.isArray(json) ? json : [];
}

/**
 * Called by the WebApi shim with every response. Fire-and-forget, never
 * affects the response.
 *
 * @param {Record<string, any>} options
 * @param {{ Item1: number; Item2: string }} result
 */
export function recordFromResponse(options, result) {
    try {
        const users = extractUsers(options, result.Item1, result.Item2);
        if (users.length > 0) {
            writeUsers(users).catch(() => {});
        }
    } catch {
        // a side channel must never break a request
    }
}

/**
 * A stored user for the clients' "do I need to ask VRChat?" check.
 *
 * @param {string} userId
 * @returns {Promise<{ user: any; fetchedAt: number } | null>} null if unknown or older than {@link storedTtlMs}
 */
export async function getStoredUser(userId) {
    if (typeof userId !== 'string' || !USER_ID_RE.test(userId)) {
        return null;
    }
    const row = await readRow(userId);
    return row && Date.now() - row.fetchedAt < storedTtlMs() ? row : null;
}

/**
 * @param {string} userId
 * @param {{ getCachedUser: (id: string) => any; fetchUser?: (id: string) => Promise<any> }} sources
 * @returns {Promise<any | null>} The user, or null if nobody has it
 */
export async function resolveUser(userId, { getCachedUser, fetchUser }) {
    const live = getCachedUser(userId);
    if (live) {
        return live;
    }
    const row = await readRow(userId);
    if (row && Date.now() - row.fetchedAt < FRESH_MS) {
        return row.user;
    }
    if (!fetchUser || Date.now() - (failedAt.get(userId) ?? 0) < NEGATIVE_MS) {
        return row?.user ?? null;
    }
    let pending = inFlight.get(userId);
    if (!pending) {
        pending = (async () => {
            try {
                const user = await fetchUser(userId);
                if (user?.id === userId) {
                    failedAt.delete(userId);
                    await writeUser(user);
                    return user;
                }
            } catch (err) {
                log.debug(`public_user_cache: fetch failed for ${userId}: ${err?.message ?? err}`);
            }
            failedAt.set(userId, Date.now());
            return null;
        })().finally(() => inFlight.delete(userId));
        inFlight.set(userId, pending);
    }
    return (await pending) ?? row?.user ?? null;
}

/** Test hook. */
export function resetUserCacheForTests() {
    ready = null;
    writeQueue = Promise.resolve();
    inFlight.clear();
    failedAt.clear();
}
