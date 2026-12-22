/**
 * TOTP auth and session tokens for the phase 3 HTTP/WS transport
 * (`server/src/http-server.ts`). Nothing here is VRChat-specific — this
 * protects the server's own `/api/*` routes, a separate concern from
 * `server/src/session.ts` (the VRChat account session).
 *
 * Originally a static password (scrypt-hashed); replaced with a rotating
 * 6-digit TOTP code (`./totp.ts`, RFC 6238) at the user's request, mid-phase-5
 * session — a sniffed *code* is worthless outside its 30s window, unlike a
 * sniffed static password, which matters given the common deployment is a
 * home-network Docker container over plain HTTP (`server/README.md`'s own
 * security notes). The *secret* is still the one long-lived credential
 * (same threat model a password hash had), so `VRCX.sqlite3` remains
 * something to treat as a secret either way.
 *
 * ## Secret source
 *
 * Checked in this order, mirroring the existing `VRCHAT_PASSWORD` env-var
 * convention already used for non-interactive VRChat login
 * (`server/src/cli.ts`):
 *
 * 1. `VRCX_SERVER_TOTP_SECRET` env var — a base32 secret, for non-interactive/Docker setup. Used directly; never
 *    re-stored.
 * 2. A secret stored via `configRepository.setString('VRCX_ServerTotpSecret', …)`, set through the `setup-totp` CLI
 *    command (which also confirms the user actually enrolled it in a real app before persisting it).
 * 3. Neither set — `serve` refuses to start rather than open an unauthenticated listener.
 *
 * ## Sessions
 *
 * Signed, self-verifying tokens (HS256, same three-part `header.payload.
 * signature` shape as a JWT — hand-rolled with `node:crypto` only, same
 * "boring on purpose" philosophy as `./totp.ts`) rather than opaque tokens
 * in an in-memory `Map`. The original in-memory design signed everyone out
 * on every `serve` restart, which defeated the desktop client's own
 * already-persisted `VRCX_ServerToken` (`src-electron/main.js`) — a crash,
 * update, or routine redeploy meant re-entering the TOTP code every time,
 * even though the client still had a perfectly good token. Verifying the
 * signature statelessly against a secret persisted in `VRCX.sqlite3`
 * (`configRepository`, same storage `./totp.ts`'s own secret uses) means a
 * token stays valid across restarts without the server remembering
 * anything about the request that issued it — exactly the property needed
 * for "bypass 2FA on launch" to actually hold. Long-lived by design
 * (`SESSION_TTL_MS`, 180 days): the TOTP code already gates *getting* a
 * token in the first place, so the token itself doesn't need a short
 * expiry to carry security weight.
 *
 * Revocation: logging out or refreshing a session adds its `jti` to a
 * denylist kept in memory and in the `revoked_session` table, so a revoked
 * token stays refused across a `serve` restart. For a short while after a
 * refresh, refreshing the old token again returns the same new token
 * ({@link REFRESH_REPLAY_WINDOW_MS}). A row is kept until the
 * token would have expired anyway, and pruned at start-up after that.
 * Listeners ({@link onSessionRevoked}, {@link onSessionReplaced}) let
 * `http-server.ts` close or re-tag the sockets that session opened.
 */
import crypto from 'node:crypto';

import sqliteService from '../../vrcx-patched/src/services/sqlite.js';
import { log } from './log.ts';
import { verifyTotpCode } from './totp.ts';

const TOTP_CONFIG_KEY = 'VRCX_ServerTotpSecret';
export const SESSION_SECRET_CONFIG_KEY = 'VRCX_ServerSessionSecret';
// Exported so http-server.ts's session cookie's Max-Age can match this
// exactly — see that file's sessionCookieHeader() for why that matters.
export const SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days

/**
 * Cached per database handle so `validateSession` — called on every
 * `/api/rpc` request and WS upgrade — doesn't hit `configRepository` each
 * time. Populated once, lazily, the first time a session is created or
 * checked against a given handle.
 */
const sessionSecretCache: WeakMap<import('./db/database.ts').DatabaseHandle, Promise<string>> = new WeakMap();

/** Revoked `jti`s, mirrored in `revoked_session`; see "Revocation" above. */
const revokedTokenIds: Set<string> = new Set();

/** Server-created, like `cookies`; `exp` is the token's own expiry in ms. */
export const CREATE_REVOKED_SESSION_TABLE =
    'CREATE TABLE IF NOT EXISTS revoked_session (jti TEXT PRIMARY KEY, exp INTEGER)';

export type SessionClaims = { jti: string; exp: number };

const revokedListeners: Set<(jti: string) => void> = new Set();
const replacedListeners: Set<(oldJti: string, next: SessionClaims) => void> = new Set();

/**
 * Called with the `jti` of a session that has ended (logout).
 *
 * @returns Removes the listener
 */
export function onSessionRevoked(listener: (jti: string) => void): () => void {
    revokedListeners.add(listener);
    return () => revokedListeners.delete(listener);
}

/**
 * Called when a refresh replaces a session with a new one: whatever the old
 * session opened now belongs to the new one.
 *
 * @returns Removes the listener
 */
export function onSessionReplaced(listener: (oldJti: string, next: SessionClaims) => void): () => void {
    replacedListeners.add(listener);
    return () => replacedListeners.delete(listener);
}

/**
 * Creates `revoked_session`, drops the rows of tokens that have expired
 * anyway, and loads the rest into the denylist. Call once the database is
 * open, before serving requests.
 */
export async function loadRevokedSessions(_handle: import('./db/database.ts').DatabaseHandle): Promise<void> {
    try {
        await sqliteService.executeNonQuery(CREATE_REVOKED_SESSION_TABLE);
        await sqliteService.executeNonQuery('DELETE FROM revoked_session WHERE exp < @now', { '@now': Date.now() });
        await sqliteService.execute((row) => {
            if (typeof row[0] === 'string') {
                revokedTokenIds.add(row[0]);
            }
        }, 'SELECT jti FROM revoked_session');
    } catch (err) {
        log.error('Could not load revoked sessions; tokens revoked before this start are accepted again', {
            message: err instanceof Error ? err.message : String(err)
        });
    }
}

/**
 * @returns The stored secret, or `null` if unset
 */
async function getStoredTotpSecret(handle: import('./db/database.ts').DatabaseHandle): Promise<string | null> {
    const value = await handle.configRepository.getString(TOTP_CONFIG_KEY, '');
    return value || null;
}

/**
 * @param secret Base32, from `./totp.ts`'s `generateTotpSecret()`
 */
export async function setServerTotp(handle: import('./db/database.ts').DatabaseHandle, secret: string) {
    await handle.configRepository.setString(TOTP_CONFIG_KEY, secret);
}

/**
 * @returns Whether a TOTP secret is configured (env var or stored)
 */
export async function hasServerTotp(handle: import('./db/database.ts').DatabaseHandle): Promise<boolean> {
    if (process.env.VRCX_SERVER_TOTP_SECRET) {
        return true;
    }
    return (await getStoredTotpSecret(handle)) !== null;
}

/**
 * @param code The 6-digit code from the user's authenticator app
 */
export async function checkTotpCode(handle: import('./db/database.ts').DatabaseHandle, code: string): Promise<boolean> {
    const secret = process.env.VRCX_SERVER_TOTP_SECRET || (await getStoredTotpSecret(handle));
    if (!secret) {
        return false;
    }
    return verifyTotpCode(secret, code);
}

/**
 * The HMAC key session tokens are signed with, persisted so it (and
 * therefore every token signed with it) survives a `serve` restart.
 * Generated once, on first use — unlike the TOTP secret, this one is never
 * shown to a user, so there's no enrollment step to gate it behind.
 */
function getSessionSecret(handle: import('./db/database.ts').DatabaseHandle): Promise<string> {
    let cached = sessionSecretCache.get(handle);
    if (cached === undefined) {
        cached = (async () => {
            const stored = await handle.configRepository.getString(SESSION_SECRET_CONFIG_KEY, '');
            if (stored) {
                return stored;
            }
            const generated = crypto.randomBytes(32).toString('hex');
            await handle.configRepository.setString(SESSION_SECRET_CONFIG_KEY, generated);
            return generated;
        })();
        sessionSecretCache.set(handle, cached);
    }
    return cached;
}

function base64url(value: unknown): string {
    const buffer = typeof value === 'string' ? Buffer.from(value) : value;
    return (buffer as Buffer).toString('base64url');
}

const JWT_HEADER = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

function signToken(payload: { iat: number; exp: number; jti: string }, secret: string): string {
    const body = base64url(JSON.stringify(payload));
    const signature = crypto.createHmac('sha256', secret).update(`${JWT_HEADER}.${body}`).digest('base64url');
    return `${JWT_HEADER}.${body}.${signature}`;
}

/**
 * @returns The decoded
 * payload, or `null` if the token is malformed, unsigned by this secret,
 * or expired
 */
function verifyToken(token: string, secret: string): { iat: number; exp: number; jti: string } | null {
    if (typeof token !== 'string') {
        return null;
    }
    const parts = token.split('.');
    if (parts.length !== 3) {
        return null;
    }
    const [header, body, signature] = parts;
    const expected = crypto.createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
    const signatureBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
        return null;
    }
    let payload: { iat: number; exp: number; jti: string };
    try {
        payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
        return null;
    }
    if (typeof payload.exp !== 'number' || payload.exp < Date.now()) {
        return null;
    }
    return payload;
}

/**
 * @returns The new session token
 */
export async function createSession(handle: import('./db/database.ts').DatabaseHandle): Promise<string> {
    const secret = await getSessionSecret(handle);
    const now = Date.now();
    return signToken(
        {
            iat: now,
            exp: now + SESSION_TTL_MS,
            jti: crypto.randomBytes(16).toString('hex')
        },
        secret
    );
}

export async function validateSession(
    handle: import('./db/database.ts').DatabaseHandle,
    token: string | undefined
): Promise<boolean> {
    if (!token) {
        return false;
    }
    const secret = await getSessionSecret(handle);
    const payload = verifyToken(token, secret);
    return !!payload && !revokedTokenIds.has(payload.jti);
}

/**
 * @returns The `jti` and expiry of a valid, unrevoked token, or null
 */
export async function readSessionClaims(
    handle: import('./db/database.ts').DatabaseHandle,
    token: string | undefined
): Promise<SessionClaims | null> {
    if (!token) {
        return null;
    }
    const payload = verifyToken(token, await getSessionSecret(handle));
    if (!payload || revokedTokenIds.has(payload.jti)) {
        return null;
    }
    return { jti: payload.jti, exp: payload.exp };
}

/**
 * How long a refresh that presents a just-replaced token still gets the token
 * that replaced it. Every tab of a browser shares one cookie and refreshes it
 * at launch, so two tabs opened together both present the old cookie; the
 * second would otherwise get a 401 and the sign-in form.
 */
export const REFRESH_REPLAY_WINDOW_MS = 30 * 1000;

/** Old `jti` → the token a refresh issued for it, until `until`. */
type Replacement = SessionClaims & { token: string; until: number };
const recentReplacements: Map<string, Replacement> = new Map();

function pruneReplacements(now: number) {
    for (const [jti, entry] of recentReplacements) {
        if (entry.until <= now) {
            recentReplacements.delete(jti);
        }
    }
}

/**
 * Follows a revoked `jti` to the live token a recent refresh replaced it with,
 * through any refresh of that one too.
 *
 * @returns The live replacement, or null once the window has passed or the
 * replacement has itself ended
 */
function liveReplacement(jti: string): Replacement | null {
    const now = Date.now();
    let entry = recentReplacements.get(jti);
    // Each step must be a newer refresh, so the chain is no longer than the
    // number of entries.
    for (let steps = 0; entry && entry.until > now && steps <= recentReplacements.size; steps++) {
        if (!revokedTokenIds.has(entry.jti)) {
            return entry;
        }
        entry = recentReplacements.get(entry.jti);
    }
    return null;
}

/**
 * Adds `jti` to the denylist and tells the listeners, before anything is
 * awaited, so a logout and a refresh of the same token always see each other.
 *
 * @returns Whether the token was live until now
 */
function revokeInMemory(jti: string, replacement: SessionClaims | null): boolean {
    if (revokedTokenIds.has(jti)) {
        return false;
    }
    revokedTokenIds.add(jti);
    if (replacement) {
        for (const listener of replacedListeners) {
            listener(jti, replacement);
        }
    } else {
        for (const listener of revokedListeners) {
            listener(jti);
        }
    }
    return true;
}

async function storeRevocation(payload: SessionClaims) {
    try {
        await sqliteService.executeNonQuery(CREATE_REVOKED_SESSION_TABLE);
        await sqliteService.executeNonQuery('INSERT OR IGNORE INTO revoked_session (jti, exp) VALUES (@jti, @exp)', {
            '@jti': payload.jti,
            '@exp': payload.exp
        });
    } catch (err) {
        // Still refused until the next restart.
        log.warn('Could not store a revoked session', { message: err instanceof Error ? err.message : String(err) });
    }
}

/**
 * Ends the session `token` belongs to (logout), in memory at once and on disk
 * so it stays revoked after a restart. A token a refresh replaced moments ago
 * ends its replacement too: the logout and the refresh came from the same
 * client, and whichever arrived first, the session must not outlive the logout.
 */
export async function destroySession(handle: import('./db/database.ts').DatabaseHandle, token: string | undefined) {
    if (!token) {
        return;
    }
    const payload = verifyToken(token, await getSessionSecret(handle));
    if (!payload) {
        return;
    }
    const ended: SessionClaims[] = [];
    if (revokeInMemory(payload.jti, null)) {
        ended.push(payload);
    } else {
        const replacement = liveReplacement(payload.jti);
        recentReplacements.delete(payload.jti);
        if (!replacement) {
            return;
        }
        if (revokeInMemory(replacement.jti, null)) {
            ended.push(replacement);
        }
    }
    for (const claims of ended) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- few rows, and each write goes through the paced SQLite queue in order
        await storeRevocation(claims);
    }
}

/**
 * Replaces the session `token` belongs to with a new one. The old token is
 * revoked as replaced, so its sockets move to the new session instead of
 * closing. Presenting the old token again within
 * {@link REFRESH_REPLAY_WINDOW_MS} returns the same new token, while that is
 * still live.
 *
 * @returns The new token, or null if `token` is not a live session (or a
 * just-replaced one)
 */
export async function refreshSession(
    handle: import('./db/database.ts').DatabaseHandle,
    token: string | undefined
): Promise<string | null> {
    if (!token) {
        return null;
    }
    const secret = await getSessionSecret(handle);
    const payload = verifyToken(token, secret);
    if (!payload) {
        return null;
    }
    // Nothing is awaited from here until the old token is revoked, so two
    // refreshes of one token cannot both mint a new one.
    const now = Date.now();
    pruneReplacements(now);
    if (revokedTokenIds.has(payload.jti)) {
        return liveReplacement(payload.jti)?.token ?? null;
    }
    const next = { iat: now, exp: now + SESSION_TTL_MS, jti: crypto.randomBytes(16).toString('hex') };
    const nextToken = signToken(next, secret);
    recentReplacements.set(payload.jti, {
        token: nextToken,
        jti: next.jti,
        exp: next.exp,
        until: now + REFRESH_REPLAY_WINDOW_MS
    });
    revokeInMemory(payload.jti, { jti: next.jti, exp: next.exp });
    await storeRevocation(payload);
    return nextToken;
}

export const SESSION_COOKIE_NAME = 'vrcx_session';

export function readSessionCookie(cookieHeader: string | undefined): string | undefined {
    if (!cookieHeader) {
        return undefined;
    }
    for (const part of cookieHeader.split(';')) {
        const [name, ...rest] = part.trim().split('=');
        if (name === SESSION_COOKIE_NAME) {
            return rest.join('=');
        }
    }
    return undefined;
}

/**
 * The desktop client isn't same-origin, so it can't rely on the
 * `HttpOnly` cookie the way the browser client does — it authenticates with
 * `Authorization: Bearer <token>` instead, using the same token
 * `/api/login`'s JSON response now also returns alongside the `Set-Cookie`
 * header. Checked first since it's the cheaper parse; falls back to the
 * cookie so nothing about the existing browser-client flow changes.
 */
/**
 * Only the `Authorization: Bearer` value, never the cookie: for routes a
 * browser page must not reach with its cookie (`/api/session/refresh`, which
 * returns the token, and `/api/import`, which replaces the database).
 */
export function readBearerToken(req: import('node:http').IncomingMessage): string | undefined {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return authHeader.slice('Bearer '.length);
    }
    return undefined;
}

export function readSessionToken(req: import('node:http').IncomingMessage): string | undefined {
    return readBearerToken(req) ?? readSessionCookie(req.headers.cookie);
}
