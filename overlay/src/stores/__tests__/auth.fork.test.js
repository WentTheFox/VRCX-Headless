/**
 * Fork (VRCX-Headless): upstream's saved-account login (`relogin`) against
 * what a headless server stores and answers when the primary password is on
 * in its database. The server keeps the encrypted passwords but cannot use
 * them; clicking the account must fail without deleting it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { reactive } from 'vue';

import {
    mergeSavedCredentials,
    NO_SAVED_PASSWORD,
    PASSWORD_PLACEHOLDER,
    redactSavedCredentials
} from '../../../../server/src/saved-credentials.ts';

const mocks = vi.hoisted(() => ({
    toast: { dismiss: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
    request: vi.fn(),
    authRequest: { getConfig: vi.fn(), verifyTOTP: vi.fn(), verifyEmailOTP: vi.fn() },
    modalStore: { prompt: vi.fn(), confirm: vi.fn(), otpPrompt: vi.fn() },
    runLogoutFlow: vi.fn(),
    getCurrentUser: vi.fn(),
    advancedSettingsStore: {
        // A client reads the primary password as off from a headless server.
        enablePrimaryPassword: false,
        setEnablePrimaryPassword: vi.fn(),
        setEnablePrimaryPasswordConfigRepository: vi.fn(),
        runAvatarAutoCleanup: vi.fn()
    },
    configRepository: { getString: vi.fn(), getBool: vi.fn(), setString: vi.fn(), setBool: vi.fn(), remove: vi.fn() },
    webApiService: {
        clearCookies: vi.fn().mockResolvedValue(undefined),
        getCookies: vi.fn().mockResolvedValue([]),
        setCookies: vi.fn().mockResolvedValue(undefined)
    },
    appDebug: {
        endpointDomain: '',
        websocketDomain: '',
        endpointDomainVrchat: 'https://api.vrchat.cloud/api/1',
        websocketDomainVrchat: 'wss://pipeline.vrchat.cloud',
        errorNoty: null
    }
}));

vi.mock('vue-sonner', () => ({ toast: mocks.toast }));
vi.mock('noty', () => ({ default: vi.fn() }));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));
vi.mock('../../services/request', () => ({ request: (...args) => mocks.request(...args) }));
vi.mock('../../api', () => ({ authRequest: mocks.authRequest }));
vi.mock('../../coordinators/authCoordinator', () => ({
    runLoginSuccessFlow: vi.fn(),
    runLogoutFlow: (...args) => mocks.runLogoutFlow(...args)
}));
vi.mock('../../coordinators/authAutoLoginCoordinator', () => ({ runHandleAutoLoginFlow: vi.fn() }));
vi.mock('../../coordinators/userCoordinator', () => ({
    getCurrentUser: (...args) => mocks.getCurrentUser(...args)
}));
vi.mock('../../services/appConfig', () => ({
    AppDebug: mocks.appDebug,
    isApiLogSuppressed: vi.fn(() => true),
    logWebRequest: vi.fn()
}));
vi.mock('../../shared/utils', () => ({ escapeTag: (value) => value }));
vi.mock('../../services/database', () => ({
    database: new Proxy({}, { get: (_target, prop) => (prop === '__esModule' ? false : vi.fn()) })
}));
vi.mock('../../services/security', () => ({ default: { encrypt: vi.fn(), decrypt: vi.fn() } }));
vi.mock('../../services/webapi', () => ({ default: mocks.webApiService }));
vi.mock('../../services/watchState', () => ({ watchState: reactive({ isLoggedIn: false }) }));
vi.mock('../../services/config', () => ({ default: mocks.configRepository }));
vi.mock('../../services/websocket', () => ({ initWebsocket: vi.fn(), closeWebSocket: vi.fn() }));
vi.mock('../../stores/settings/advanced', () => ({ useAdvancedSettingsStore: () => mocks.advancedSettingsStore }));
vi.mock('../../stores/settings/general', () => ({
    useGeneralSettingsStore: () => ({ autoLoginDelayEnabled: false, autoLoginDelaySeconds: 0 })
}));
vi.mock('../../stores/modal', () => ({ useModalStore: () => mocks.modalStore }));
vi.mock('../../shared/utils/base/ui', () => ({ flashWindow: vi.fn() }));
vi.mock('../../stores/updateLoop', () => ({ useUpdateLoopStore: () => ({ setNextCurrentUserRefresh: vi.fn() }) }));
vi.mock('../../stores/user', () => ({ useUserStore: () => ({ currentUser: {} }) }));
vi.mock('../../stores/vrcx', () => ({
    useVrcxStore: () => ({ waitForDatabaseInit: vi.fn().mockResolvedValue(true) })
}));
vi.mock('worker-timers', () => ({ setTimeout: vi.fn() }));

const CIPHERTEXT = 'fixture-ciphertext';

/** The server's database: one saved login, its password encrypted with the primary password. */
let serverStored;

/** As `$throw(0, err, endpoint)` in `src/services/request.js` builds it for a failed `Execute`. */
function executeFailure(message, endpoint) {
    const err = new Error(`api.error.message.error_message: ${message}\napi.error.message.endpoint: "${endpoint}"`);
    err.status = 0;
    err.endpoint = endpoint;
    return err;
}

let useAuthStore;

describe('saved-account login on a server with the primary password on', () => {
    beforeAll(async () => {
        ({ useAuthStore } = await import('../auth'));
    }, 30000);

    beforeEach(() => {
        vi.clearAllMocks();
        serverStored = JSON.stringify({
            usr_saved: {
                user: { id: 'usr_saved', displayName: 'Saved User' },
                loginParams: { username: 'saved@example.com', password: CIPHERTEXT, endpoint: '', websocket: '' },
                cookies: 'fixture-cookie-blob'
            }
        });
        // The client's config reads and writes, as the server answers them.
        mocks.configRepository.getString.mockImplementation(async (key, defaultValue = null) =>
            key === 'savedCredentials' ? redactSavedCredentials(serverStored) : defaultValue
        );
        mocks.configRepository.setString.mockImplementation(async (key, value) => {
            if (key === 'savedCredentials') {
                serverStored = mergeSavedCredentials(serverStored, value);
            }
        });
        mocks.authRequest.getConfig.mockResolvedValue({ json: {} });
        // The server's Execute: with the primary password on it has no
        // password to put in place of the placeholder.
        mocks.request.mockImplementation(async (endpoint, { headers }) => {
            const [, password] = atob(headers.Authorization.replace('Basic ', '')).split(':');
            expect(decodeURIComponent(password)).toBe(PASSWORD_PLACEHOLDER);
            throw executeFailure(NO_SAVED_PASSWORD, endpoint);
        });
        mocks.getCurrentUser.mockRejectedValue(Object.assign(new Error('401 Unauthorized'), { status: 401 }));
    });

    afterEach(() => {
        mocks.appDebug.endpointDomain = '';
        mocks.appDebug.websocketDomain = '';
    });

    test('clicking the account fails and keeps the saved login and its encrypted password', async () => {
        setActivePinia(createPinia());
        const store = useAuthStore();
        const user = await store.getSavedCredentials('usr_saved');
        expect(user.loginParams.password).toBe(PASSWORD_PLACEHOLDER);

        await expect(store.relogin(user)).rejects.toThrow(NO_SAVED_PASSWORD);

        // The placeholder took the password path, not the cookie path, whose
        // 401 reads as an expired session and deletes the login.
        expect(mocks.request).toHaveBeenCalledWith('auth/user', expect.anything());
        expect(mocks.getCurrentUser).not.toHaveBeenCalled();
        expect(mocks.toast.success).not.toHaveBeenCalledWith('message.auth.account_removed');
        const kept = JSON.parse(serverStored);
        expect(kept.usr_saved.loginParams.password).toBe(CIPHERTEXT);
        expect(kept.usr_saved.cookies).toBe('fixture-cookie-blob');
    });

    test('an entry offered with no password would be deleted by the 401 of the cookie path', async () => {
        setActivePinia(createPinia());
        const store = useAuthStore();
        const user = await store.getSavedCredentials('usr_saved');
        user.loginParams.password = '';

        await expect(store.relogin(user)).rejects.toThrow('401');

        expect(mocks.toast.success).toHaveBeenCalledWith('message.auth.account_removed');
        expect(JSON.parse(serverStored)).toEqual({});
    });
});

/**
 * Every path in upstream's auth store that writes `savedCredentials`, run as a
 * client through the server's redacted read and merged write. Which account
 * the server's session then holds is the webapi shim's part
 * (server/test/webapi-shim.test.ts).
 */
describe('saved logins written through a client', () => {
    const TYPED = 'fixture-pw-typed';
    const STORED = 'fixture-pw-stored';
    const OTHER_STORED = 'fixture-pw-other';
    let lastUserLoggedIn;
    /** What VRChat answers the Basic `auth/user` login with. */
    let loginAnswer;
    /** The username and password of each Basic login the client sent. */
    let logins;

    function savedLogin(id, username, password, endpoint = '', websocket = '') {
        return {
            user: { id, displayName: `Display ${id}` },
            loginParams: { username, password, endpoint, websocket },
            cookies: `cookies-${id}`
        };
    }

    function newStore() {
        setActivePinia(createPinia());
        return useAuthStore();
    }

    beforeAll(async () => {
        ({ useAuthStore } = await import('../auth'));
    }, 30000);

    beforeEach(() => {
        vi.clearAllMocks();
        lastUserLoggedIn = 'usr_saved';
        serverStored = JSON.stringify({ usr_saved: savedLogin('usr_saved', 'saved@example.com', STORED) });
        mocks.configRepository.getString.mockImplementation(async (key, defaultValue = null) => {
            if (key === 'savedCredentials') {
                return redactSavedCredentials(serverStored);
            }
            return key === 'lastUserLoggedIn' ? lastUserLoggedIn : defaultValue;
        });
        mocks.configRepository.setString.mockImplementation(async (key, value) => {
            if (key === 'savedCredentials') {
                serverStored = mergeSavedCredentials(serverStored, value);
            } else if (key === 'lastUserLoggedIn') {
                lastUserLoggedIn = value;
            }
        });
        mocks.authRequest.getConfig.mockResolvedValue({ json: {} });
        mocks.authRequest.verifyTOTP.mockResolvedValue({});
        mocks.authRequest.verifyEmailOTP.mockResolvedValue({});
        mocks.getCurrentUser.mockResolvedValue({});
        loginAnswer = { id: 'usr_new' };
        logins = [];
        mocks.request.mockImplementation(async (_endpoint, { headers }) => {
            const [username, password] = atob(headers.Authorization.replace('Basic ', ''))
                .split(':')
                .map(decodeURIComponent);
            logins.push({ username, password });
            return loginAnswer;
        });
    });

    afterEach(() => {
        mocks.appDebug.endpointDomain = '';
        mocks.appDebug.websocketDomain = '';
    });

    async function loginAs(store, form, user = { id: 'usr_new', displayName: 'New' }) {
        Object.assign(store.loginForm, form);
        await store.login();
        // What the store's watch on `isLoggedIn` does once VRChat answers.
        await store.updateStoredUser(user);
    }

    test('a login with "save credentials" stores the typed password', async () => {
        await loginAs(newStore(), { username: 'new', password: TYPED, saveCredentials: true });

        const stored = JSON.parse(serverStored);
        expect(stored.usr_new.loginParams).toEqual({ username: 'new', password: TYPED, endpoint: '', websocket: '' });
        expect(stored.usr_saved.loginParams.password).toBe(STORED);
        expect(lastUserLoggedIn).toBe('usr_new');
    });

    test('a login with "save credentials" at a custom endpoint stores its endpoint and websocket', async () => {
        await loginAs(newStore(), {
            username: 'new',
            password: TYPED,
            endpoint: 'https://custom.invalid/api/1',
            websocket: 'wss://custom.invalid',
            saveCredentials: true
        });

        expect(JSON.parse(serverStored).usr_new.loginParams).toEqual({
            username: 'new',
            password: TYPED,
            endpoint: 'https://custom.invalid/api/1',
            websocket: 'wss://custom.invalid'
        });
    });

    test('a login without "save credentials" stores nothing new and keeps the saved ones', async () => {
        const before = serverStored;

        await loginAs(newStore(), { username: 'new', password: TYPED, saveCredentials: false });

        expect(JSON.parse(serverStored)).toEqual(JSON.parse(before));
    });

    test('a login completed by a TOTP code stores the typed password', async () => {
        loginAnswer = { requiresTwoFactorAuth: ['totp'] };
        mocks.modalStore.otpPrompt.mockResolvedValue({ ok: true, value: '123456' });

        await loginAs(newStore(), { username: 'new', password: TYPED, saveCredentials: true });

        expect(mocks.authRequest.verifyTOTP).toHaveBeenCalledWith({ code: '123456' });
        await vi.waitFor(() => expect(mocks.getCurrentUser).toHaveBeenCalled());
        expect(JSON.parse(serverStored).usr_new.loginParams.password).toBe(TYPED);
    });

    test('a login completed by an email code stores the typed password', async () => {
        loginAnswer = { requiresTwoFactorAuth: ['emailOtp'] };
        mocks.modalStore.otpPrompt.mockResolvedValue({ ok: true, value: '654321' });

        await loginAs(newStore(), { username: 'new', password: TYPED, saveCredentials: true });

        expect(mocks.authRequest.verifyEmailOTP).toHaveBeenCalledWith({ code: '654321' });
        await vi.waitFor(() => expect(mocks.getCurrentUser).toHaveBeenCalled());
        expect(JSON.parse(serverStored).usr_new.loginParams.password).toBe(TYPED);
    });

    test('clicking a saved login sends the placeholder and keeps its password, endpoint and cookies', async () => {
        serverStored = JSON.stringify({
            usr_saved: savedLogin(
                'usr_saved',
                'saved@example.com',
                STORED,
                'https://custom.invalid/api/1',
                'wss://custom.invalid'
            )
        });
        const before = JSON.parse(serverStored);
        loginAnswer = { id: 'usr_saved' };
        const store = newStore();

        await store.relogin(await store.getSavedCredentials('usr_saved'));
        await store.updateStoredUser({ id: 'usr_saved', displayName: 'Renamed' });

        expect(logins).toEqual([{ username: 'saved@example.com', password: PASSWORD_PLACEHOLDER }]);
        expect(mocks.appDebug.endpointDomain).toBe('https://custom.invalid/api/1');
        const after = JSON.parse(serverStored);
        expect(after.usr_saved.loginParams).toEqual(before.usr_saved.loginParams);
        expect(after.usr_saved.cookies).toBe(before.usr_saved.cookies);
        expect(after.usr_saved.user.displayName).toBe('Renamed');
    });

    test('switching to another saved account keeps both saved logins', async () => {
        serverStored = JSON.stringify({
            usr_saved: savedLogin('usr_saved', 'saved@example.com', STORED),
            usr_other: savedLogin('usr_other', 'other@example.com', OTHER_STORED)
        });
        loginAnswer = { id: 'usr_other' };
        const store = newStore();

        await store.relogin(await store.getSavedCredentials('usr_other'));
        await store.updateStoredUser({ id: 'usr_other', displayName: 'Other' });

        expect(logins).toEqual([{ username: 'other@example.com', password: PASSWORD_PLACEHOLDER }]);
        expect(lastUserLoggedIn).toBe('usr_other');
        const after = JSON.parse(serverStored);
        expect(after.usr_saved.loginParams.password).toBe(STORED);
        expect(after.usr_other.loginParams.password).toBe(OTHER_STORED);
        expect(after.usr_other.cookies).toBe('cookies-usr_other');
    });

    test('adding an account while signed in as another keeps the first one', async () => {
        const store = newStore();
        await store.relogin(await store.getSavedCredentials('usr_saved'));
        await store.updateStoredUser({ id: 'usr_saved', displayName: 'Saved' });

        await loginAs(store, { username: 'new', password: TYPED, saveCredentials: true });

        expect(logins.at(-1)).toEqual({ username: 'new', password: TYPED });
        expect(lastUserLoggedIn).toBe('usr_new');
        const after = JSON.parse(serverStored);
        expect(Object.keys(after).sort()).toEqual(['usr_new', 'usr_saved']);
        expect(after.usr_saved.loginParams.password).toBe(STORED);
        expect(after.usr_new.loginParams.password).toBe(TYPED);
    });

    test('re-keying legacy name-keyed logins keeps them', async () => {
        serverStored = JSON.stringify({
            'saved@example.com': {
                user: { id: 'usr_saved' },
                loginParmas: { username: 'saved@example.com', password: STORED },
                cookies: 'cookies-legacy'
            }
        });

        await newStore().migrateStoredUsers();

        const stored = JSON.parse(serverStored);
        expect(Object.keys(stored)).toEqual(['usr_saved']);
        expect(stored.usr_saved.loginParams.password).toBe(STORED);
        expect(stored.usr_saved.cookies).toBe('cookies-legacy');
    });

    test('removing a saved login deletes it', async () => {
        await newStore().deleteSavedLogin('usr_saved');

        expect(JSON.parse(serverStored)).toEqual({});
    });

    test('moving a saved login to another endpoint drops its stored password', async () => {
        const moved = JSON.parse(redactSavedCredentials(serverStored));
        moved.usr_saved.loginParams.endpoint = 'https://elsewhere.invalid/api/1';

        await mocks.configRepository.setString('savedCredentials', JSON.stringify(moved));

        const after = JSON.parse(serverStored);
        expect(after.usr_saved.loginParams.endpoint).toBe('https://elsewhere.invalid/api/1');
        expect(after.usr_saved.loginParams.password).toBe('');
    });
});
