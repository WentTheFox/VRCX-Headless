/**
 * The resync (`shared/link/resync.ts`), driven through the real link with a
 * fake transport and recording actions: its steps and their order, its two
 * forms, what it holds and delivers, its retries, and a client that is not
 * signed in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { RESYNC_FAILED_TOAST, RESYNC_LIMITS } from '../../../shared/link/resync.ts';
import { untilSignInSettled } from '../../../client-web/shims/link-actions.ts';
import { watchState } from '../../../vrcx/src/services/watchState.js';
import { fakeActions, FakeTransport, quietLog } from './fakes.ts';

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
    watchState.isLoggedIn = false;
    watchState.isFriendsLoaded = false;
});

/** A link connected once before sign-in, then signed in, with every action recording into `steps`. */
async function connected(overrides: Record<string, any> = {}) {
    const steps: string[] = [];
    const transport = new FakeTransport();
    let signedIn = false;
    const record =
        (name: string, result?: unknown) =>
        async (...args: any[]): Promise<any> => {
            steps.push(args.length ? `${name}(${args.join(',')})` : name);
            return result;
        };
    const actions = fakeActions({
        isSignedIn: () => signedIn,
        setResyncing: (on: boolean) => {
            steps.push(`setResyncing(${on})`);
        },
        waitForOutbox: record('waitForOutbox'),
        rereadConfig: record('rereadConfig'),
        reloadCurrentUser: record('reloadCurrentUser'),
        runInitFriendsListFlow: record('runInitFriendsListFlow'),
        refreshFriends: record('refreshFriends'),
        runFriendsListLaterSteps: record('runFriendsListLaterSteps'),
        runLoginLoaders: record('runLoginLoaders'),
        loadGroupInstances: record('loadGroupInstances'),
        reloadTable: record('reloadTable'),
        initFriendLogHistoryTable: record('initFriendLogHistoryTable'),
        initNotifications: record('initNotifications'),
        applyVrcFrame: (raw: string) => steps.push(`vrc ${raw}`),
        applyObserved: (message: any) => steps.push(`observed ${message.seq}`),
        applyConfig: (message: any) => steps.push(`config ${message.key}`),
        ...overrides
    });
    const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog, random: () => 0.5 });
    await link.start();
    transport.hello({ seq: 10 });
    await vi.advanceTimersByTimeAsync(0);
    signedIn = true;
    steps.length = 0;
    const signOut = () => {
        signedIn = false;
    };
    return { steps, transport, actions, link, signOut };
}

const config = (seq: number, key: string) => ({
    t: 'config',
    seq,
    key,
    value: 1,
    removed: false,
    version: 0,
    by: null
});
const observed = (seq: number) => ({ t: 'observed', seq, kind: 'groupInstances', items: [], by: null });

describe('the resync', () => {
    it('runs the full form in order, then delivers what it held and clears the flag', async () => {
        const { steps, transport } = await connected();
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(steps).toEqual([
            'setResyncing(true)',
            'waitForOutbox',
            'rereadConfig',
            'reloadCurrentUser',
            'runInitFriendsListFlow',
            'runLoginLoaders(full)',
            'loadGroupInstances',
            'reloadTable(feed)',
            'reloadTable(gameLog)',
            'initFriendLogHistoryTable',
            'initNotifications',
            'setResyncing(false)'
        ]);
    });

    it('runs the desktop form while a game is running: friends refreshed, "friends loaded" never cleared', async () => {
        const { steps, transport, actions } = await connected({ isGameRunning: async () => true });
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(steps.slice(3, 7)).toEqual([
            'reloadCurrentUser',
            'refreshFriends',
            'runFriendsListLaterSteps',
            'runLoginLoaders(desktop)'
        ]);
        expect(steps).not.toContain('runInitFriendsListFlow');
        expect(actions.setPipelineConnected).not.toHaveBeenCalledWith(false);
    });

    it('loads the group instances only while the friends list is loaded', async () => {
        const { steps, transport } = await connected({
            isGameRunning: async () => true,
            isFriendsLoaded: () => false
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(steps).toContain('initNotifications');
        expect(steps).not.toContain('loadGroupInstances');
    });

    it('holds messages, drops frames and observations the reload read, and delivers the rest in order', async () => {
        let release: () => void = () => {};
        const { steps, transport } = await connected({
            reloadCurrentUser: () =>
                new Promise<void>((resolve) => {
                    release = resolve;
                })
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        // Before the reload starts: read by it.
        transport.send({ t: 'vrc', seq: 11, raw: 'before' });
        transport.send(observed(12));
        transport.send(config(13, 'early'));
        await vi.advanceTimersByTimeAsync(0);
        expect(steps).toEqual(['setResyncing(true)', 'waitForOutbox', 'rereadConfig']);
        // After it: delivered.
        transport.send({ t: 'vrc', seq: 14, raw: 'after' });
        transport.send(observed(15));
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(steps.slice(-4)).toEqual(['config early', 'vrc after', 'observed 15', 'setResyncing(false)']);
        expect(steps).not.toContain('vrc before');
        expect(steps).not.toContain('observed 12');
    });

    it('retries a full form whose friends list did not load, with back-off, toasting once and keeping what it held, unmuted between runs', async () => {
        let loaded = false;
        const toast = vi.fn();
        const { steps, transport } = await connected({ isFriendsLoaded: () => loaded, toast });
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(steps.filter((step) => step === 'runInitFriendsListFlow')).toHaveLength(1);
        expect(toast).toHaveBeenCalledWith('warning', RESYNC_FAILED_TOAST);
        // Waiting to retry: errors are shown again, and a message that arrives is still held.
        expect(steps.at(-1)).toBe('setResyncing(false)');
        transport.send({ t: 'vrc', seq: 11, raw: 'during' });
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.retryFirstMs / 2);
        expect(steps).not.toContain('vrc during');

        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.retryFirstMs);
        expect(steps.filter((step) => step === 'runInitFriendsListFlow')).toHaveLength(2);
        expect(steps.filter((step) => step === 'setResyncing(true)')).toHaveLength(2);
        expect(toast).toHaveBeenCalledOnce();
        loaded = true;
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.retryFirstMs * 2);
        expect(steps.filter((step) => step === 'runInitFriendsListFlow')).toHaveLength(3);
        expect(steps.at(-1)).toBe('setResyncing(false)');
        // The frame arrived before the successful reload started, so the reload read it.
        expect(steps).not.toContain('vrc during');
        expect(toast).toHaveBeenCalledOnce();
    });

    it('retries a failed full form at once, though its friends-list flow left "friends loaded" clear', async () => {
        let flows = 0;
        const toast = vi.fn();
        const { steps, transport } = await connected({
            toast,
            // The real wait, on upstream's own flags: signed in, friends list loaded.
            untilSignInSettled,
            isSignedIn: () => watchState.isLoggedIn,
            isFriendsLoaded: () => watchState.isFriendsLoaded,
            runInitFriendsListFlow: async () => {
                flows += 1;
                steps.push('runInitFriendsListFlow');
                // As upstream's flow does: clears the flag first, sets it only once the friends load.
                watchState.isFriendsLoaded = false;
                if (flows > 1) {
                    watchState.isFriendsLoaded = true;
                }
            }
        });
        watchState.isLoggedIn = true;
        watchState.isFriendsLoaded = true;
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(flows).toBe(1);
        expect(toast).toHaveBeenCalledWith('warning', RESYNC_FAILED_TOAST);

        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.retryFirstMs * (1 + RESYNC_LIMITS.jitter));
        expect(flows).toBe(2);
        expect(steps.at(-1)).toBe('setResyncing(false)');
        expect(toast).toHaveBeenCalledOnce();
    });

    it('drops what it holds past the size limit and starts again, once', async () => {
        let release: () => void = () => {};
        let rereads = 0;
        const { steps, transport } = await connected({
            rereadConfig: () => {
                rereads += 1;
                return rereads === 1
                    ? new Promise<void>((resolve) => {
                          release = resolve;
                      })
                    : Promise.resolve();
            }
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        const big = 'x'.repeat(RESYNC_LIMITS.holdBytes / 2);
        transport.send(config(11, 'dropped'));
        transport.send({ t: 'vrc', seq: 12, raw: big });
        transport.send({ t: 'vrc', seq: 13, raw: big });
        transport.send(config(14, 'kept'));
        await vi.advanceTimersByTimeAsync(0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(rereads).toBe(2);
        expect(steps).toContain('config kept');
        expect(steps).not.toContain('config dropped');
        expect(steps.filter((step) => step === 'setResyncing(false)')).toHaveLength(1);
    });

    it('drops what it holds past 60 s and starts again', async () => {
        let release: () => void = () => {};
        let rereads = 0;
        const { steps, transport } = await connected({
            rereadConfig: () => {
                rereads += 1;
                return rereads === 1
                    ? new Promise<void>((resolve) => {
                          release = resolve;
                      })
                    : Promise.resolve();
            }
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        transport.send(config(11, 'dropped'));
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.holdMs + 1);
        transport.send({ t: 'hb', seq: 11 });
        transport.send(config(12, 'late'));
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(rereads).toBe(2);
        expect(steps).toContain('config late');
        expect(steps).not.toContain('config dropped');
    });

    it('signed out: re-reads the settings, delivers only held settings, and loads nothing', async () => {
        let signedIn = true;
        let release: () => void = () => {};
        const { steps, transport } = await connected({
            isSignedIn: () => signedIn,
            rereadConfig: () =>
                new Promise<void>((resolve) => {
                    steps.push('rereadConfig');
                    release = resolve;
                })
        });
        signedIn = false;
        transport.send({ t: 'resync', reason: 'pipeline' });
        transport.send(config(11, 'theme'));
        transport.send({ t: 'vrc', seq: 12, raw: 'frame' });
        transport.send(observed(13));
        await vi.advanceTimersByTimeAsync(0);
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(steps).toEqual(['setResyncing(true)', 'rereadConfig', 'config theme', 'setResyncing(false)']);
    });

    it('waits for a sign-in in progress, so the friends-list flow never runs beside its own', async () => {
        const steps: string[] = [];
        const transport = new FakeTransport();
        let settle: () => void = () => {};
        const actions = fakeActions({
            // Signed in, the friends list still loading, when the link first connects.
            isSignedIn: () => true,
            untilSignInSettled: () =>
                new Promise<void>((resolve) => {
                    settle = resolve;
                }),
            setResyncing: (on: boolean) => {
                steps.push(`setResyncing(${on})`);
            },
            runInitFriendsListFlow: async () => {
                steps.push('runInitFriendsListFlow');
            },
            applyVrcFrame: (raw: string) => steps.push(`vrc ${raw}`)
        });
        const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog, random: () => 0.5 });
        await link.start();
        transport.hello({ seq: 10 });
        transport.send({ t: 'vrc', seq: 11, raw: 'meanwhile' });
        await vi.advanceTimersByTimeAsync(5_000);
        expect(steps).toEqual([]);

        settle();
        await vi.advanceTimersByTimeAsync(0);
        expect(steps).toEqual(['setResyncing(true)', 'runInitFriendsListFlow', 'setResyncing(false)']);
    });

    it('gives up on a sign-in that never finishes, retries, and stops waiting when the link stops', async () => {
        const toast = vi.fn();
        const waits: AbortSignal[] = [];
        const { steps, transport, link } = await connected({
            toast,
            // A sign-in whose friends list failed with the logout branch off: never settles.
            untilSignInSettled: (signal: AbortSignal) =>
                new Promise<void>((_resolve, reject) => {
                    waits.push(signal);
                    signal.addEventListener('abort', () => reject(signal.reason));
                })
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        transport.send({ t: 'vrc', seq: 11, raw: 'held' });
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.signInSettleMs - 1);
        expect(toast).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(waits[0].aborted).toBe(true);
        expect(toast).toHaveBeenCalledWith('warning', RESYNC_FAILED_TOAST);
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.retryFirstMs * (1 + RESYNC_LIMITS.jitter));
        expect(waits).toHaveLength(2);
        expect(waits[1].aborted).toBe(false);
        expect(steps).not.toContain('vrc held');
        expect(steps).not.toContain('setResyncing(true)');

        link.stop();
        expect(waits[1].aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(RESYNC_LIMITS.signInSettleMs * 2);
        expect(waits).toHaveLength(2);
        expect(toast).toHaveBeenCalledOnce();
    });

    it('takes no further step once the client signs out, and delivers only settings', async () => {
        let release: () => void = () => {};
        const { steps, transport, signOut } = await connected({
            reloadCurrentUser: () =>
                new Promise<void>((resolve) => {
                    steps.push('reloadCurrentUser');
                    release = resolve;
                })
        });
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        expect(steps.at(-1)).toBe('reloadCurrentUser');
        transport.send({ t: 'vrc', seq: 11, raw: 'held' });
        transport.send(config(12, 'theme'));
        signOut();
        release();
        await vi.advanceTimersByTimeAsync(0);
        expect(steps.slice(-3)).toEqual(['reloadCurrentUser', 'config theme', 'setResyncing(false)']);
    });

    it('abandons the resync and clears the flag when the link stops', async () => {
        const { steps, transport, link } = await connected({ rereadConfig: () => new Promise<void>(() => {}) });
        transport.send({ t: 'resync', reason: 'pipeline' });
        await vi.advanceTimersByTimeAsync(0);
        link.stop();
        expect(steps).toEqual(['setResyncing(true)', 'waitForOutbox', 'setResyncing(false)']);
    });
});
