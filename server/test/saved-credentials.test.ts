/**
 * Saved VRChat logins as clients see and write them (`server/src/saved-credentials.ts`).
 * Every password here is a fixture string, not a real one.
 */
import { describe, expect, it } from 'vitest';

import {
    findStoredLogin,
    isSavedCredentialsJson,
    mergeSavedCredentials,
    PASSWORD_PLACEHOLDER,
    redactSavedCredentials
} from '../src/saved-credentials.ts';

const PW_A = 'fixture-pw-a';
const PW_B = 'fixture-pw-b';

function entry(id: string, username: string, password: string, extra: Record<string, any> = {}) {
    return {
        user: { id, displayName: `Display ${id}` },
        loginParams: { username, password, endpoint: '', websocket: '' },
        cookies: 'fixture-cookie-blob',
        ...extra
    };
}

function stored(entries: Record<string, any>): string {
    return JSON.stringify(entries);
}

describe('redactSavedCredentials', () => {
    it('keeps only the user and the username, endpoint and websocket', () => {
        const raw = stored({
            usr_a: {
                ...entry('usr_a', 'alpha', PW_A, { surprise: 'kept out' }),
                loginParams: {
                    username: 'alpha',
                    password: PW_A,
                    endpoint: 'https://example.invalid/api/1',
                    websocket: 'wss://example.invalid',
                    extra: 'kept out'
                }
            }
        });

        expect(JSON.parse(redactSavedCredentials(raw))).toEqual({
            usr_a: {
                user: { id: 'usr_a', displayName: 'Display usr_a' },
                loginParams: {
                    username: 'alpha',
                    password: PASSWORD_PLACEHOLDER,
                    endpoint: 'https://example.invalid/api/1',
                    websocket: 'wss://example.invalid'
                }
            }
        });
    });

    it('returns a legacy loginParmas entry as loginParams, without its password', () => {
        const legacy = entry('usr_a', 'alpha', PW_A);
        const raw = stored({ alpha: { user: legacy.user, loginParmas: legacy.loginParams, cookies: legacy.cookies } });

        const redacted = redactSavedCredentials(raw);

        expect(JSON.parse(redacted).alpha.loginParams).toEqual({
            username: 'alpha',
            password: PASSWORD_PLACEHOLDER,
            endpoint: '',
            websocket: ''
        });
        expect(redacted).not.toContain('loginParmas');
        expect(redacted).not.toContain(PW_A);
        expect(redacted).not.toContain('fixture-cookie-blob');
    });

    it('shows the placeholder wherever a password is stored', () => {
        const raw = stored({ usr_a: entry('usr_a', 'alpha', PW_A), usr_b: entry('usr_b', 'beta', '') });

        const redacted = JSON.parse(redactSavedCredentials(raw));
        expect(redacted.usr_a.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
        expect(redacted.usr_b.loginParams.password).toBe('');
    });

    it('reads anything but a JSON object as no saved logins', () => {
        expect(redactSavedCredentials('not json')).toBe('{}');
        expect(redactSavedCredentials('[1]')).toBe('{}');
        expect(redactSavedCredentials(null)).toBe('{}');
        expect(isSavedCredentialsJson('{}')).toBe(true);
        expect(isSavedCredentialsJson('[]')).toBe(false);
        expect(isSavedCredentialsJson('nope')).toBe(false);
    });
});

describe('mergeSavedCredentials', () => {
    const storedRaw = stored({ usr_a: entry('usr_a', 'alpha', PW_A), usr_b: entry('usr_b', 'beta', PW_B) });

    function clientCopy(): Record<string, any> {
        return JSON.parse(redactSavedCredentials(storedRaw));
    }

    it('keeps the stored password for a placeholder or an empty one', () => {
        const incoming = clientCopy();
        incoming.usr_b.loginParams.password = '';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe(PW_A);
        expect(merged.usr_b.loginParams.password).toBe(PW_B);
    });

    it('replaces the stored password with a typed one', () => {
        const incoming = clientCopy();
        incoming.usr_a.loginParams.password = 'fixture-pw-new';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe('fixture-pw-new');
    });

    it('drops the stored password when the client changes the username', () => {
        const incoming = clientCopy();
        incoming.usr_b.loginParams.username = 'someone-else';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_b.loginParams.password).toBe('');
        expect(merged.usr_a.loginParams.password).toBe(PW_A);
    });

    it("keeps the stored cookies and ignores the client's", () => {
        const incoming = clientCopy();
        incoming.usr_a.cookies = 'client-cookie-blob';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.cookies).toBe('fixture-cookie-blob');
    });

    it('keeps the stored password while only the websocket or the path changes', () => {
        const incoming = clientCopy();
        incoming.usr_a.loginParams.endpoint = 'https://api.vrchat.cloud/api/1';
        incoming.usr_a.loginParams.websocket = 'wss://elsewhere.invalid';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams).toEqual({
            username: 'alpha',
            password: PW_A,
            endpoint: 'https://api.vrchat.cloud/api/1',
            websocket: 'wss://elsewhere.invalid'
        });
    });

    it('drops the stored password when the client moves the login to another endpoint', () => {
        const incoming = clientCopy();
        incoming.usr_a.loginParams.endpoint = 'https://custom.invalid/api/1';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe('');
        expect(merged.usr_a.loginParams.endpoint).toBe('https://custom.invalid/api/1');
        expect(findStoredLogin(JSON.stringify(merged), 'alpha', 'https://custom.invalid')).toBeNull();
    });

    it('drops the stored password for an endpoint that is not a URL', () => {
        const incoming = clientCopy();
        incoming.usr_a.loginParams.endpoint = 'not a url';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe('');
    });

    it('stores a typed password at a custom endpoint, as a login with "save credentials" writes it', () => {
        const incoming = {
            ...clientCopy(),
            usr_c: {
                user: { id: 'usr_c' },
                loginParams: {
                    username: 'gamma',
                    password: 'fixture-pw-c',
                    endpoint: 'https://custom.invalid/api/1',
                    websocket: 'wss://custom.invalid'
                }
            }
        };

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_c.loginParams).toEqual(incoming.usr_c.loginParams);
        expect(merged.usr_c).not.toHaveProperty('cookies');
        expect(merged.usr_a.loginParams.password).toBe(PW_A);
    });

    it('keeps the stored cookies when the login moves', () => {
        const incoming = clientCopy();
        incoming.usr_a.loginParams.endpoint = 'https://custom.invalid/api/1';
        incoming.usr_a.loginParams.password = 'fixture-pw-new';

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe('fixture-pw-new');
        expect(merged.usr_a.cookies).toBe('fixture-cookie-blob');
    });

    it('matches an entry without a user id by its key', () => {
        const raw = stored({ alpha: { loginParams: { username: 'alpha', password: PW_A }, cookies: 'c-a' } });
        const incoming = JSON.parse(redactSavedCredentials(raw));

        const merged = JSON.parse(mergeSavedCredentials(raw, JSON.stringify(incoming)));

        expect(merged.alpha.loginParams.password).toBe(PW_A);
        expect(merged.alpha.cookies).toBe('c-a');
    });

    it('prefers the id-keyed entry over a legacy name-keyed one for the same user', () => {
        const both = stored({
            alpha: {
                user: { id: 'usr_a' },
                loginParmas: { username: 'alpha', password: 'fixture-pw-old' },
                cookies: 'c-old'
            },
            usr_a: entry('usr_a', 'alpha', PW_A)
        });
        const incoming = { usr_a: JSON.parse(redactSavedCredentials(both)).usr_a };

        const merged = JSON.parse(mergeSavedCredentials(both, JSON.stringify(incoming)));

        expect(merged.usr_a.loginParams.password).toBe(PW_A);
        expect(merged.usr_a.cookies).toBe('fixture-cookie-blob');
    });

    it('deletes a stored entry the client left out', () => {
        const incoming = clientCopy();
        delete incoming.usr_b;

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(Object.keys(merged)).toEqual(['usr_a']);
    });

    it('never stores the placeholder for an account it has no password for', () => {
        const incoming = {
            usr_c: { user: { id: 'usr_c' }, loginParams: { username: 'gamma', password: PASSWORD_PLACEHOLDER } }
        };

        const merged = JSON.parse(mergeSavedCredentials(storedRaw, JSON.stringify(incoming)));

        expect(merged.usr_c.loginParams.password).toBe('');
    });

    it("keeps every password through upstream's re-keying of legacy name-keyed entries", () => {
        const legacyRaw = stored({
            alpha: { user: { id: 'usr_a' }, loginParmas: { username: 'alpha', password: PW_A }, cookies: 'c-a' },
            beta: entry('usr_b', 'beta', PW_B)
        });
        // The client reads the redacted copy and normalises it as
        // `getAllSavedCredentials` does.
        const savedCredentials = JSON.parse(redactSavedCredentials(legacyRaw));

        // Copied from `migrateStoredUsers` in vrcx-patched/src/stores/auth.js.
        for (const name in savedCredentials) {
            const userId = savedCredentials[name]?.user?.id;
            if (userId && userId !== name) {
                savedCredentials[userId] = savedCredentials[name];
                delete savedCredentials[name];
            }
        }

        const merged = JSON.parse(mergeSavedCredentials(legacyRaw, JSON.stringify(savedCredentials)));

        expect(Object.keys(merged).toSorted()).toEqual(['usr_a', 'usr_b']);
        expect(merged.usr_a.loginParams.password).toBe(PW_A);
        expect(merged.usr_a.cookies).toBe('c-a');
        expect(merged.usr_a).not.toHaveProperty('loginParmas');
        expect(merged.usr_b.loginParams.password).toBe(PW_B);
    });
});

describe('findStoredLogin', () => {
    const raw = stored({
        usr_a: entry('usr_a', 'alpha', PW_A),
        usr_b: {
            ...entry('usr_b', 'beta', PW_B),
            loginParams: { username: 'beta', password: PW_B, endpoint: 'https://example.invalid/api/1', websocket: '' }
        }
    });

    it("finds the entry for the username at the request's origin, with its user id", () => {
        expect(findStoredLogin(raw, 'alpha', 'https://api.vrchat.cloud')).toEqual({ password: PW_A, userId: 'usr_a' });
        expect(findStoredLogin(raw, 'beta', 'https://example.invalid')).toEqual({ password: PW_B, userId: 'usr_b' });
    });

    it('finds nothing at another origin, for another name or without a password', () => {
        expect(findStoredLogin(raw, 'alpha', 'https://example.invalid')).toBeNull();
        expect(findStoredLogin(raw, 'nobody', 'https://api.vrchat.cloud')).toBeNull();
        expect(
            findStoredLogin(stored({ usr_a: entry('usr_a', 'alpha', '') }), 'alpha', 'https://api.vrchat.cloud')
        ).toBeNull();
    });
});
