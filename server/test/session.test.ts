/**
 * `scheduleSessionRestoreRetries` (`server/src/session.ts`) — the retry loop
 * that self-heals a `serve` process from "restoreSession() didn't resolve
 * with a user at boot" without needing a manual restart. Uses the
 * `restoreSessionFn`/`waitForPipelineConnectedFn` test seams (same "default
 * parameter as injection point" pattern as
 * `src/coordinators/authAutoLoginCoordinator.js`'s own `isOnline` option)
 * since real ESM bindings can't be mocked the way `module.exports` can.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDatabase } from '../src/db/database.ts';
import { log } from '../src/log.ts';
import {
    accountReady,
    loginWithCredentials,
    restoreNow,
    scheduleSessionRestoreRetries,
    startUpdateLoopOnce,
    superviseSession,
    watchState,
    whenAccountInitialised
} from '../src/session.ts';

describe('scheduleSessionRestoreRetries', () => {
    let dir: string;
    let handle: Awaited<ReturnType<typeof openDatabase>>;

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-headless-session-retry-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true
        });
        await handle.configRepository.init();
    });

    afterAll(async () => {
        await handle?.close();
        rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(async () => {
        await handle.configRepository.setString('lastUserLoggedIn', '');
        vi.useRealTimers();
    });

    function fakeStores(): Record<string, any> {
        return { updateLoop: { updateLoop: vi.fn() } };
    }

    it('is a no-op when there was never a saved session to restore', async () => {
        // lastUserLoggedIn deliberately left unset for this one test.
        const restoreSessionFn = vi.fn();
        const stores = fakeStores();

        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn
        });

        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(restoreSessionFn).not.toHaveBeenCalled();
        expect(stores.updateLoop.updateLoop).not.toHaveBeenCalled();
        stop();
    });

    it('retries on the documented backoff and stops once restoreSession succeeds', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', 'usr_test');
        const restoreSessionFn = vi
            .fn()
            .mockResolvedValueOnce(null) // attempt 1: still not connected
            .mockResolvedValueOnce(null) // attempt 2: still not connected
            .mockResolvedValueOnce({ id: 'usr_test' }); // attempt 3: connected
        const waitForPipelineConnectedFn = vi.fn().mockResolvedValue(undefined);
        const stores = fakeStores();

        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn,
            waitForPipelineConnectedFn,
            retryDelaysMs: [10_000, 30_000, 60_000],
            steadyStateMs: 300_000
        });

        expect(restoreSessionFn).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(10_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(30_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(60_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(3);
        expect(waitForPipelineConnectedFn).toHaveBeenCalledTimes(1);
        expect(stores.updateLoop.updateLoop).toHaveBeenCalledTimes(1);

        // No further retries scheduled after success.
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(3);
        expect(stores.updateLoop.updateLoop).toHaveBeenCalledTimes(1);

        stop();
    });

    it('falls back to the steady-state delay once the fixed backoff schedule is exhausted', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', 'usr_test');
        const restoreSessionFn = vi.fn().mockResolvedValue(null);
        const stores = fakeStores();

        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn,
            retryDelaysMs: [1_000],
            steadyStateMs: 5_000
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);

        // Fixed schedule exhausted — next retry should be steadyStateMs, not
        // immediate.
        await vi.advanceTimersByTimeAsync(4_999);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(restoreSessionFn).toHaveBeenCalledTimes(2);

        stop();
    });

    it('restoreNow restores at once from the steady delay, shares one restore, and starts the delays again', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', 'usr_test');
        let finish: (value: unknown) => void;
        const restoreSessionFn = vi
            .fn()
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(null)
            .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
            .mockResolvedValue(null);
        const stop = await scheduleSessionRestoreRetries(fakeStores(), handle, {
            restoreSessionFn,
            retryDelaysMs: [10_000, 30_000],
            steadyStateMs: 300_000
        });
        await vi.advanceTimersByTimeAsync(40_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(2);

        // The loop now waits 5 minutes; a client's sign-in does not.
        const first = restoreNow();
        const second = restoreNow();
        await vi.advanceTimersByTimeAsync(0);
        expect(restoreSessionFn).toHaveBeenCalledTimes(3);
        finish(null);
        await Promise.all([first, second]);
        expect(restoreSessionFn).toHaveBeenCalledTimes(3);

        // The failed attempt is followed by the first delay again, not the steady one.
        await vi.advanceTimersByTimeAsync(10_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(4);
        stop();
        await restoreNow();
        expect(restoreSessionFn).toHaveBeenCalledTimes(4);
    });

    it('restoreNow does nothing while signed in', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', 'usr_test');
        const restoreSessionFn = vi.fn().mockResolvedValue(null);
        const stop = await scheduleSessionRestoreRetries(fakeStores(), handle, { restoreSessionFn });
        watchState.isLoggedIn = true;
        try {
            await restoreNow();
            expect(restoreSessionFn).not.toHaveBeenCalled();
        } finally {
            watchState.isLoggedIn = false;
            stop();
        }
    });

    it('the returned stop function prevents any further retries', async () => {
        await handle.configRepository.setString('lastUserLoggedIn', 'usr_test');
        const restoreSessionFn = vi.fn().mockResolvedValue(null);
        const stores = fakeStores();

        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn,
            retryDelaysMs: [1_000],
            steadyStateMs: 1_000
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);

        stop();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);
    });

    it('resumeUserId retries even though lastUserLoggedIn was wiped, and writes it back each attempt', async () => {
        // runLogoutFlow leaves lastUserLoggedIn unset.
        const restoreSessionFn = vi.fn().mockResolvedValue(null);
        const stores: Record<string, any> = { ...fakeStores(), auth: { loginForm: {} } };

        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn,
            retryDelaysMs: [1_000],
            steadyStateMs: 1_000,
            resumeUserId: 'usr_resume'
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);
        expect(await handle.configRepository.getString('lastUserLoggedIn', '')).toBe('usr_resume');
        expect(stores.auth.loginForm.lastUserLoggedIn).toBe('usr_resume');
        stop();
    });

    it('logs a retry whose config write fails and tries again', async () => {
        const setString = vi.fn().mockRejectedValueOnce(new Error('disk I/O error')).mockResolvedValue(undefined);
        const failingHandle = { configRepository: { setString } } as unknown as typeof handle;
        const restoreSessionFn = vi.fn().mockResolvedValue({ id: 'usr_resume' });
        const stores = fakeStores();
        const errorLog = vi.spyOn(log, 'error').mockImplementation(() => {});
        const stop = await scheduleSessionRestoreRetries(stores, failingHandle, {
            restoreSessionFn,
            waitForPipelineConnectedFn: vi.fn().mockResolvedValue(undefined),
            retryDelaysMs: [1_000, 2_000],
            resumeUserId: 'usr_resume'
        });

        await vi.advanceTimersByTimeAsync(1_000);
        expect(errorLog).toHaveBeenCalledWith(
            'VRChat session restore retry failed',
            expect.objectContaining({ message: 'disk I/O error' })
        );
        expect(restoreSessionFn).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(2_000);
        expect(setString).toHaveBeenCalledTimes(2);
        expect(restoreSessionFn).toHaveBeenCalledTimes(1);
        expect(stores.updateLoop.updateLoop).toHaveBeenCalledTimes(1);
        errorLog.mockRestore();
        stop();
    });

    it('a restore after a runtime logout does not start a second polling daemon', async () => {
        // Same shape as upstream's src/stores/updateLoop.js: re-arms itself
        // every second for ever, with no "already running" flag.
        let ticks = 0;
        const loop = { updateLoop: vi.fn() };
        loop.updateLoop.mockImplementation(() => {
            ticks += 1;
            setTimeout(() => loop.updateLoop(), 1000);
        });
        const stores = { updateLoop: loop };

        // Boot: the daemon is started once.
        expect(startUpdateLoopOnce(stores)).toBe(true);

        // Runtime logout, then superviseSession's retry restores the session.
        const stop = await scheduleSessionRestoreRetries(stores, handle, {
            restoreSessionFn: vi.fn().mockResolvedValue({ id: 'usr_resume' }),
            waitForPipelineConnectedFn: vi.fn().mockResolvedValue(undefined),
            retryDelaysMs: [1_000],
            resumeUserId: 'usr_resume'
        });
        await vi.advanceTimersByTimeAsync(1_000);

        ticks = 0;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(ticks).toBe(10);
        stop();
    });
});

describe('startUpdateLoopOnce', () => {
    it('starts the daemon once per store, however often it is called', () => {
        const a = { updateLoop: { updateLoop: vi.fn() } };
        const b = { updateLoop: { updateLoop: vi.fn() } };
        expect(startUpdateLoopOnce(a)).toBe(true);
        expect(startUpdateLoopOnce(a)).toBe(false);
        expect(startUpdateLoopOnce({ ...a })).toBe(false);
        expect(startUpdateLoopOnce(b)).toBe(true);
        expect(a.updateLoop.updateLoop).toHaveBeenCalledTimes(1);
        expect(b.updateLoop.updateLoop).toHaveBeenCalledTimes(1);
    });
});

describe('superviseSession', () => {
    afterEach(() => {
        watchState.isLoggedIn = false;
    });

    it('arms the retry loop when a logged-in session drops, and disarms on recovery', async () => {
        const stopRetries = vi.fn();
        const scheduleFn = vi.fn().mockResolvedValue(stopRetries);
        const stores = { user: { currentUser: { id: 'usr_a' } } };
        watchState.isLoggedIn = true;

        const stop = superviseSession(stores, {} as any, { scheduleFn });

        watchState.isLoggedIn = false;
        await vi.waitFor(() => expect(scheduleFn).toHaveBeenCalledTimes(1));
        expect(scheduleFn.mock.calls[0][2]).toEqual({ resumeUserId: 'usr_a' });

        watchState.isLoggedIn = true;
        await vi.waitFor(() => expect(stopRetries).toHaveBeenCalledTimes(1));
        stop();
    });

    it('reports a sign-in again once the friends list has loaded, and not the first sign-in', async () => {
        const scheduleFn = vi.fn().mockResolvedValue(vi.fn());
        const onReSignIn = vi.fn();
        const stores = { user: { currentUser: { id: 'usr_a' } } };
        watchState.isFriendsLoaded = false;
        const stop = superviseSession(stores, {} as any, { scheduleFn, onReSignIn });
        try {
            watchState.isLoggedIn = true;
            watchState.isFriendsLoaded = true;
            await new Promise((r) => setTimeout(r, 20));
            expect(onReSignIn).not.toHaveBeenCalled();

            watchState.isLoggedIn = false;
            watchState.isFriendsLoaded = false;
            await vi.waitFor(() => expect(scheduleFn).toHaveBeenCalledTimes(1));
            watchState.isLoggedIn = true;
            await new Promise((r) => setTimeout(r, 20));
            expect(onReSignIn).not.toHaveBeenCalled();
            watchState.isFriendsLoaded = true;
            await vi.waitFor(() => expect(onReSignIn).toHaveBeenCalledTimes(1));
        } finally {
            watchState.isFriendsLoaded = false;
            stop();
        }
    });

    it('does nothing when it was never logged in', async () => {
        const scheduleFn = vi.fn();
        watchState.isLoggedIn = false;
        const stop = superviseSession({ user: { currentUser: null } }, {} as any, { scheduleFn });
        watchState.isLoggedIn = true; // login with no id yet...
        watchState.isLoggedIn = false;
        await new Promise((r) => setTimeout(r, 20));
        expect(scheduleFn).not.toHaveBeenCalled();
        stop();
    });
});

describe('accountReady', () => {
    afterEach(() => {
        watchState.isLoggedIn = false;
        watchState.isFriendsLoaded = false;
    });

    it('is false until the first sign-in has loaded the friends list, then follows the session', async () => {
        const initialised = whenAccountInitialised();
        expect(accountReady()).toBe(false);
        watchState.isLoggedIn = true;
        await new Promise((r) => setTimeout(r, 0));
        expect(accountReady()).toBe(false);
        watchState.isFriendsLoaded = true;
        await initialised;
        expect(accountReady()).toBe(true);
        watchState.isFriendsLoaded = false;
        expect(accountReady()).toBe(false);
    });
});

describe('loginWithCredentials', () => {
    afterEach(() => {
        watchState.isLoggedIn = false;
    });

    it("fills the store's unwrapped login form, so login() sends the typed account to the typed endpoint", async () => {
        // A Pinia setup store hands out `loginForm` unwrapped: the form's
        // fields sit on the object itself, not under `.value`.
        const loginForm: Record<string, any> = { username: '', password: '', endpoint: '', websocket: '' };
        let sent: Record<string, any> | null = null;
        const stores: Record<string, any> = {
            auth: {
                loginForm,
                login: vi.fn(async () => {
                    sent = { ...loginForm };
                    watchState.isLoggedIn = true;
                })
            },
            user: { currentUser: { id: 'usr_a' } }
        };

        const user = await loginWithCredentials(stores as any, {
            username: 'name',
            password: 'secret',
            endpoint: 'http://localhost:1/api/1',
            websocket: 'ws://localhost:1'
        });

        expect(user).toEqual({ id: 'usr_a' });
        expect(sent).toMatchObject({
            username: 'name',
            password: 'secret',
            endpoint: 'http://localhost:1/api/1',
            websocket: 'ws://localhost:1',
            saveCredentials: true
        });
        expect(loginForm).not.toHaveProperty('value');
    });
});
