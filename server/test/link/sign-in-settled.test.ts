/**
 * `untilSignInSettled`, on upstream's real `watchState`: what a resync
 * waits for, so it never runs the friends-list flow beside a sign-in's own.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { untilSignInSettled } from '../../../client-web/shims/link-actions.ts';
import { watchState } from '../../../vrcx-patched/src/services/watchState.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
    watchState.isLoggedIn = false;
    watchState.isFriendsLoaded = false;
});

describe('untilSignInSettled', () => {
    it('resolves at once when signed out, or signed in with the friends list loaded', async () => {
        await expect(untilSignInSettled()).resolves.toBeUndefined();
        watchState.isLoggedIn = true;
        watchState.isFriendsLoaded = true;
        await expect(untilSignInSettled()).resolves.toBeUndefined();
    });

    it('waits while a sign-in is loading the friends list, until it has', async () => {
        watchState.isLoggedIn = true;
        let settled = false;
        void untilSignInSettled().then(() => (settled = true));
        await tick();
        expect(settled).toBe(false);
        watchState.isFriendsLoaded = true;
        await tick();
        expect(settled).toBe(true);
    });

    it('rejects with the reason, and stops watching, when its signal aborts', async () => {
        watchState.isLoggedIn = true;
        const controller = new AbortController();
        let settled = false;
        const wait = untilSignInSettled(controller.signal).then(() => (settled = true));
        controller.abort(new Error('gave up'));
        await expect(wait).rejects.toThrow('gave up');
        watchState.isFriendsLoaded = true;
        await tick();
        expect(settled).toBe(false);
        await expect(untilSignInSettled(controller.signal)).rejects.toThrow('gave up');
    });

    it('stops waiting when the sign-in fails and signs out', async () => {
        watchState.isLoggedIn = true;
        let settled = false;
        void untilSignInSettled().then(() => (settled = true));
        await tick();
        watchState.isLoggedIn = false;
        await tick();
        expect(settled).toBe(true);
    });
});
