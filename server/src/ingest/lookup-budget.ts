/**
 * Bounds the VRChat lookups device lines cause. Upstream's `player-joined`
 * handler fetches a player it has not cached, the user and their public
 * profile (`src/coordinators/gameLogCoordinator.js`), without waiting for
 * either.
 *
 * - A replayed line makes no lookup: the request layer answers it with a local failure, `skipped: replayed line`, without
 *   a request. A replay can hold a day of joins, and the desktop looked those players up when it saw them.
 * - A live line's lookups share a per-minute budget (`VRCX_INGEST_LOOKUPS_PER_MINUTE`, default 30), and a user VRChat
 *   answered 404 for is not asked for again for a while (`VRCX_INGEST_MISSING_USER_HOURS`, default 24), so a busy
 *   instance or a malformed line cannot cause a burst of requests.
 *
 * Outside an ingest context nothing changes.
 */
import { currentIngestContext } from './context.ts';

export const SKIPPED_REPLAYED = 'skipped: replayed line';
export const SKIPPED_BUDGET = 'skipped: lookup budget for device lines spent';
export const SKIPPED_MISSING = 'skipped: VRChat reported this user missing';

export const DEFAULT_LOOKUPS_PER_MINUTE = 30;
export const DEFAULT_MISSING_USER_HOURS = 24;

/** The user id a `users/{id}` or `profile/{id}` GET asks for, or null for any other request. */
export function lookedUpUser(options: Record<string, any> | null | undefined): string | null {
    const method = String(options?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' || typeof options?.url !== 'string') {
        return null;
    }
    const url = URL.parse(options.url);
    const match = url === null ? null : /\/(?:users|profile)\/(usr_[^/?#]+)$/.exec(url.pathname);
    return match === null ? null : decodeURIComponent(match[1]);
}

function positiveNumber(value: string | undefined, fallback: number): number {
    const parsed = Number(value?.trim() || Number.NaN);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export class LookupBudget {
    readonly perMinute: number;
    readonly missingForMs: number;
    #now: () => number;
    #recent: number[] = [];
    #missing = new Map<string, number>();
    /** Lookups skipped and made, for health and the dry run's report */
    readonly counts = { replayed: 0, budget: 0, missing: 0, made: 0 };

    constructor({
        perMinute = positiveNumber(process.env.VRCX_INGEST_LOOKUPS_PER_MINUTE, DEFAULT_LOOKUPS_PER_MINUTE),
        missingHours = positiveNumber(process.env.VRCX_INGEST_MISSING_USER_HOURS, DEFAULT_MISSING_USER_HOURS),
        now = Date.now
    }: { perMinute?: number; missingHours?: number; now?: () => number } = {}) {
        this.perMinute = perMinute;
        this.missingForMs = missingHours * 60 * 60 * 1000;
        this.#now = now;
    }

    /**
     * Whether the server's request may go ahead.
     *
     * @returns The local failure's text, or null to send it
     */
    check(options: Record<string, any>): string | null {
        const context = currentIngestContext();
        if (context === null) {
            return null;
        }
        const userId = lookedUpUser(options);
        if (userId === null) {
            return null;
        }
        if (context.replay === true) {
            this.counts.replayed++;
            return SKIPPED_REPLAYED;
        }
        const now = this.#now();
        const missingSince = this.#missing.get(userId);
        if (missingSince !== undefined) {
            if (now - missingSince < this.missingForMs) {
                this.counts.missing++;
                return SKIPPED_MISSING;
            }
            this.#missing.delete(userId);
        }
        this.#recent = this.#recent.filter((at) => now - at < 60_000);
        if (this.#recent.length >= this.perMinute) {
            this.counts.budget++;
            return SKIPPED_BUDGET;
        }
        this.#recent.push(now);
        this.counts.made++;
        return null;
    }

    /** Remembers a user VRChat answered 404 for, from a request a device line caused. */
    noteResult(options: Record<string, any>, status: number) {
        if (status !== 404 || currentIngestContext() === null) {
            return;
        }
        const userId = lookedUpUser(options);
        if (userId !== null) {
            this.#missing.set(userId, this.#now());
        }
    }
}

let installed: LookupBudget | null = null;

/** The budget the server's request layer consults; none until `serve` installs one. */
export function lookupBudget(): LookupBudget | null {
    return installed;
}

export function installLookupBudget(budget: LookupBudget | null): void {
    installed = budget;
}

/**
 * Keeps a skipped lookup from becoming an unhandled rejection. Upstream's
 * handler starts `userRequest.getUser` and `getPublicProfile` without waiting,
 * so a refusal would otherwise reach the process as one. Only calls made in
 * an ingest context are marked handled; the caller still gets the promise.
 */
export function guardIngestLookups(userRequest: Record<string, any>): void {
    for (const name of ['getUser', 'getPublicProfile']) {
        const original = userRequest[name];
        if (typeof original !== 'function' || original.__ingestGuarded) {
            continue;
        }
        const guarded = function (this: unknown, ...args: unknown[]) {
            const result = original.apply(this, args);
            if (currentIngestContext() !== null && typeof result?.catch === 'function') {
                result.catch(() => {});
            }
            return result;
        };
        guarded.__ingestGuarded = true;
        userRequest[name] = guarded;
    }
}
