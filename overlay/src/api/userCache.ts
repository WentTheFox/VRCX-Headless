// Fork-owned (no upstream counterpart). Lets `queryRequest.ts`'s `user`
// resource answer from the server's persistent user cache
// (`server/src/user-cache.js`) instead of spending a VRChat API call.
import type { Json } from '../types/vrcx';
import { applyUser } from '../coordinators/userCoordinator';
import { createRateLimiter } from '../shared/utils/throttle';
import { executeWithBackoff } from '../shared/utils/retry';
import { useUserStore } from '../stores';
import userRequest from './user';

type StoredUser = { user: Json<any>; fetchedAt: number } | null;

// Protects the account's rate limit when many unseen users are wanted at once
// (a full instance's worth). Only the real VRChat call goes through this: a
// hit in the server's cache is a cheap local lookup and is never delayed.
// A sliding window (at most 10 calls per 10 s, so a lone request is immediate),
// at most 2 in flight, and a backoff when VRChat answers 429.
const API_LIMIT_PER_INTERVAL = 10;
const API_INTERVAL_MS = 10_000;
const API_MAX_CONCURRENT = 2;
const limiter = createRateLimiter({ limitPerInterval: API_LIMIT_PER_INTERVAL, intervalMs: API_INTERVAL_MS });
let active = 0;
const waiting: Array<() => void> = [];

const isRateLimited = (err: unknown) =>
    /(^|\D)429(\D|$)/.test(typeof err === 'string' ? err : JSON.stringify(err) + String(err));

async function throttledGetUser(params: { userId: string }) {
    while (active >= API_MAX_CONCURRENT) {
        await new Promise<void>((resolve) => waiting.push(resolve));
    }
    active++;
    try {
        return await limiter.schedule(() =>
            executeWithBackoff(() => userRequest.getUser(params), {
                maxRetries: 3,
                baseDelay: 5000,
                shouldRetry: isRateLimited
            })
        );
    } finally {
        active--;
        waiting.shift()?.();
    }
}

/**
 * `userRequest.getUser`, except a user this client has never held in memory is
 * first looked up in the server's persistent cache (a user the server has seen
 * at any point in the last `VRCX_USER_CACHE_TTL` seconds, mass fetches
 * included). `window.UserCache` is installed per platform by
 * `src/plugins/interopApi.js` (clients) and `server/src/webapi-init.js`
 * (server); where it's absent this is exactly `getUser`.
 *
 * A user already in `cachedUsers` always goes to the API: this call is then a
 * refresh, and re-applying older stored data over a newer in-memory ref would
 * fire false feed/notification diffs (`applyUser` diffs existing refs). A
 * brand-new ref is created without diffing, so that path is safe.
 *
 * `user.dialog` and `user.force` deliberately don't use this: opening a
 * profile or pressing refresh asks for fresh data.
 */
export async function getUserPreferCache(params: { userId: string }) {
    const cache = (globalThis as any).UserCache;
    if (cache?.get && !useUserStore().cachedUsers.has(params.userId)) {
        let stored: StoredUser = null;
        try {
            stored = await cache.get(params.userId);
        } catch {
            // a cache miss, not an error
        }
        if (stored?.user?.id === params.userId) {
            const json = { ...stored.user, $lastFetch: stored.fetchedAt };
            return { json, params, ref: applyUser(json) };
        }
    }
    return throttledGetUser(params);
}
