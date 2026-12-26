/**
 * TOTP secret source precedence and session token lifecycle for the phase 3
 * HTTP/WS transport (`server/src/http-auth.ts`). The TOTP algorithm itself
 * (RFC 6238 test vectors etc.) is covered by `totp.test.ts` — this file is
 * about the *source precedence* (env var vs. stored secret) and sessions.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../src/db/database.ts';
import {
    checkTotpCode,
    createSession,
    destroySession,
    hasServerTotp,
    onSessionReplaced,
    onSessionRevoked,
    readSessionClaims,
    readSessionCookie,
    readSessionToken,
    refreshSession,
    REFRESH_REPLAY_WINDOW_MS,
    setServerTotp,
    validateSession
} from '../src/http-auth.ts';
import { generateTotpCode, generateTotpSecret } from '../src/totp.ts';

describe('session tokens', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-sessions-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
    });

    afterEach(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('validates a token it created and rejects an unknown one', async () => {
        const token = await createSession(handle);
        expect(await validateSession(handle, token)).toBe(true);
        expect(await validateSession(handle, 'not-a-real-token')).toBe(false);
        expect(await validateSession(handle, undefined)).toBe(false);
    });

    it('invalidates a token after destroySession', async () => {
        const token = await createSession(handle);
        await destroySession(handle, token);
        expect(await validateSession(handle, token)).toBe(false);
    });

    it('rejects a token signed with a different secret', async () => {
        await createSession(handle);
        const otherDir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-sessions-other-'));
        const otherHandle = await openDatabase({
            databasePath: path.join(otherDir, 'VRCX.sqlite3'),
            create: true
        });
        await otherHandle.configRepository.init();
        try {
            const token = await createSession(otherHandle);
            expect(await validateSession(handle, token)).toBe(false);
        } finally {
            await otherHandle.close();
            rmSync(otherDir, { recursive: true, force: true });
        }
    });

    it('survives a fresh handle reopening the same database (restart)', async () => {
        const restartDir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-sessions-restart-'));
        const databasePath = path.join(restartDir, 'VRCX.sqlite3');
        try {
            const firstHandle = await openDatabase({
                databasePath,
                create: true
            });
            await firstHandle.configRepository.init();
            const token = await createSession(firstHandle);
            await firstHandle.close();

            const secondHandle = await openDatabase({ databasePath });
            await secondHandle.configRepository.init();
            expect(await validateSession(secondHandle, token)).toBe(true);
            await secondHandle.close();
        } finally {
            rmSync(restartDir, { recursive: true, force: true });
        }
    });
});

describe('revoked sessions', () => {
    it('stay refused after a restart, and expired ones are pruned', async () => {
        const restartDir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-revoked-'));
        const databasePath = path.join(restartDir, 'VRCX.sqlite3');
        try {
            const firstHandle = await openDatabase({ databasePath, create: true });
            await firstHandle.configRepository.init();
            const revoked = await createSession(firstHandle);
            const kept = await createSession(firstHandle);
            await destroySession(firstHandle, revoked);
            firstHandle.sqlite.ExecuteNonQuery("INSERT INTO revoked_session (jti, exp) VALUES ('long-expired', 1)");
            await firstHandle.close();

            // A new process: fresh modules, so nothing is remembered in memory.
            vi.resetModules();
            const db = await import('../src/db/database.ts');
            const auth = await import('../src/http-auth.ts');
            const secondHandle = await db.openDatabase({ databasePath });
            await secondHandle.configRepository.init();
            try {
                expect(await auth.validateSession(secondHandle, revoked)).toBe(true);
                await auth.loadRevokedSessions(secondHandle);
                expect(await auth.validateSession(secondHandle, revoked)).toBe(false);
                expect(await auth.validateSession(secondHandle, kept)).toBe(true);
                expect(await auth.readSessionClaims(secondHandle, revoked)).toBeNull();
                expect(secondHandle.sqlite.Execute('SELECT jti FROM revoked_session')).toHaveLength(1);
            } finally {
                await secondHandle.close();
            }
        } finally {
            rmSync(restartDir, { recursive: true, force: true });
        }
    }, 60000);

    it('tell listeners whether a session ended or was replaced', async () => {
        const listenDir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-listeners-'));
        const listenHandle = await openDatabase({ databasePath: path.join(listenDir, 'VRCX.sqlite3'), create: true });
        await listenHandle.configRepository.init();
        const ended: string[] = [];
        const replaced: [string, string][] = [];
        const stopEnded = onSessionRevoked((jti) => ended.push(jti));
        const stopReplaced = onSessionReplaced((oldJti, next) => replaced.push([oldJti, next.jti]));
        try {
            const first = await createSession(listenHandle);
            const second = await createSession(listenHandle);
            const firstJti = (await readSessionClaims(listenHandle, first)).jti;
            const secondClaims = await readSessionClaims(listenHandle, second);

            const refreshed = await refreshSession(listenHandle, first);
            const refreshedJti = (await readSessionClaims(listenHandle, refreshed)).jti;
            expect(replaced).toEqual([[firstJti, refreshedJti]]);
            expect(ended).toEqual([]);

            await destroySession(listenHandle, second);
            expect(ended).toEqual([secondClaims.jti]);

            // A second logout of the same token does nothing.
            await destroySession(listenHandle, second);
            expect(ended).toEqual([secondClaims.jti]);
        } finally {
            stopEnded();
            stopReplaced();
            await listenHandle.close();
            rmSync(listenDir, { recursive: true, force: true });
        }
    });
});

describe('refreshing a session', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-refresh-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    afterEach(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('revokes the old token and returns a live new one', async () => {
        const old = await createSession(handle);
        const next = await refreshSession(handle, old);
        expect(next).not.toBe(old);
        expect(await validateSession(handle, next)).toBe(true);
        expect(await validateSession(handle, old)).toBe(false);
    });

    it('refuses an unknown or ended token', async () => {
        expect(await refreshSession(handle, undefined)).toBeNull();
        expect(await refreshSession(handle, 'not-a-real-token')).toBeNull();
        const ended = await createSession(handle);
        await destroySession(handle, ended);
        expect(await refreshSession(handle, ended)).toBeNull();
    });

    it('gives two refreshes of the same token at once the same new token', async () => {
        const old = await createSession(handle);
        const [first, second] = await Promise.all([refreshSession(handle, old), refreshSession(handle, old)]);
        expect(first).toBeTruthy();
        expect(second).toBe(first);
        expect(await validateSession(handle, first)).toBe(true);
    });

    it('gives a repeat refresh the same new token only within the window', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const old = await createSession(handle);
        const next = await refreshSession(handle, old);

        vi.setSystemTime(Date.now() + REFRESH_REPLAY_WINDOW_MS - 1000);
        expect(await refreshSession(handle, old)).toBe(next);

        vi.setSystemTime(Date.now() + 2000);
        expect(await refreshSession(handle, old)).toBeNull();
        expect(await validateSession(handle, next)).toBe(true);
    });

    it('refuses a repeat refresh once the new token has logged out', async () => {
        const old = await createSession(handle);
        const next = await refreshSession(handle, old);
        await destroySession(handle, next);
        expect(await refreshSession(handle, old)).toBeNull();
    });

    it('follows a repeat refresh through a later refresh of the new token', async () => {
        const old = await createSession(handle);
        const next = await refreshSession(handle, old);
        const latest = await refreshSession(handle, next);
        expect(await refreshSession(handle, old)).toBe(latest);
    });

    it('leaves no live session when a logout comes before a refresh of the same token', async () => {
        const old = await createSession(handle);
        await destroySession(handle, old);
        expect(await refreshSession(handle, old)).toBeNull();
    });

    it('leaves no live session when a refresh comes before a logout of the same token', async () => {
        const ended: string[] = [];
        const stop = onSessionRevoked((jti) => ended.push(jti));
        try {
            const old = await createSession(handle);
            const next = await refreshSession(handle, old);
            await destroySession(handle, old);
            expect(await validateSession(handle, next)).toBe(false);
            expect(ended).toEqual([jtiOf(next)]);
            expect(await refreshSession(handle, old)).toBeNull();
        } finally {
            stop();
        }
    });

    it.each([
        ['logout first', true],
        ['refresh first', false]
    ])('leaves no live session when a logout and a refresh race (%s)', async (_name, logoutFirst) => {
        const old = await createSession(handle);
        const logout = () => destroySession(handle, old).then(() => null);
        const refresh = () => refreshSession(handle, old);
        const results = await Promise.all(logoutFirst ? [logout(), refresh()] : [refresh(), logout()]);
        // A refresh that wins the race issues one token, which must not survive the logout.
        const issued = results.filter((token) => typeof token === 'string');
        expect(issued).toHaveLength(logoutFirst ? 0 : 1);
        for (const token of issued) {
            expect(await validateSession(handle, token)).toBe(false);
        }
        expect(await validateSession(handle, old)).toBe(false);
        expect(await refreshSession(handle, old)).toBeNull();
    });

    /** The `jti` of a token, whether or not it is still live. */
    function jtiOf(token: string): string {
        return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).jti;
    }
});

describe('readSessionCookie', () => {
    it('finds the session cookie among others', () => {
        expect(readSessionCookie('other=1; vrcx_session=abc123; another=2')).toBe('abc123');
    });

    it('returns undefined when absent', () => {
        expect(readSessionCookie('other=1')).toBeUndefined();
        expect(readSessionCookie(undefined)).toBeUndefined();
    });
});

describe('readSessionToken', () => {
    function fakeRequest(headers: Record<string, string | undefined>): import('node:http').IncomingMessage {
        return { headers } as any;
    }

    it('prefers the Authorization: Bearer header over a cookie', () => {
        expect(
            readSessionToken(
                fakeRequest({
                    authorization: 'Bearer from-header',
                    cookie: 'vrcx_session=from-cookie'
                })
            )
        ).toBe('from-header');
    });

    it('falls back to the cookie when there is no Authorization header', () => {
        expect(readSessionToken(fakeRequest({ cookie: 'vrcx_session=from-cookie' }))).toBe('from-cookie');
    });

    it('ignores a non-Bearer Authorization header', () => {
        expect(
            readSessionToken(
                fakeRequest({
                    authorization: 'Basic dXNlcjpwYXNz',
                    cookie: 'vrcx_session=from-cookie'
                })
            )
        ).toBe('from-cookie');
    });

    it('returns undefined when neither is present', () => {
        expect(readSessionToken(fakeRequest({}))).toBeUndefined();
    });
});

describe('TOTP secret source precedence', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeEach(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-http-auth-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        // `configRepository.setString` needs the `configs` table; `.init()`
        // creates just that (CREATE TABLE IF NOT EXISTS), same as
        // server/src/cli.ts's `info` command does, without running the full
        // migration these tests have no other need for.
        await handle.configRepository.init();
    });

    afterEach(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    afterEach(() => {
        delete process.env.VRCX_SERVER_TOTP_SECRET;
    });

    it('reports no secret configured until one is set', async () => {
        expect(await hasServerTotp(handle)).toBe(false);
        expect(await checkTotpCode(handle, '123456')).toBe(false);
    });

    it('accepts a code generated from a secret set via setServerTotp', async () => {
        const secret = generateTotpSecret();
        await setServerTotp(handle, secret);
        expect(await hasServerTotp(handle)).toBe(true);
        expect(await checkTotpCode(handle, generateTotpCode(secret))).toBe(true);
        expect(await checkTotpCode(handle, '000000')).toBe(false);
    });

    it('prefers VRCX_SERVER_TOTP_SECRET over the stored secret', async () => {
        const storedSecret = generateTotpSecret();
        const envSecret = generateTotpSecret();
        await setServerTotp(handle, storedSecret);
        process.env.VRCX_SERVER_TOTP_SECRET = envSecret;
        expect(await checkTotpCode(handle, generateTotpCode(storedSecret))).toBe(false);
        expect(await checkTotpCode(handle, generateTotpCode(envSecret))).toBe(true);
    });
});
