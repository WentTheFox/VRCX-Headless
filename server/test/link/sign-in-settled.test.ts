/**
 * `untilSignInSettled`, on upstream's real `watchState`: what a resync
 * waits for, so it never runs the friends-list flow beside a sign-in's own.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { untilSignInSettled } from '../../../client-web/shims/link-actions.ts';
import { watchState } from '../../../vrcx/src/services/watchState.js';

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
