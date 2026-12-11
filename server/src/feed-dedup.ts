/**
 * Wraps the 5 feed-writing methods on the real, unmodified `database`
 * facade (`src/services/database/feed.js`), plus `addFriendLogHistory`
 * (`src/services/database/friendLogHistory.js`), with a near-duplicate
 * check.
 *
 * Both the server's own pipeline processing and every client's RPC-relayed
 * "write" call the exact same method on this shared object (Node's module
 * cache guarantees one instance) -- the client still runs the real,
 * unmodified `handlePipeline` against relayed pipeline frames, same
 * reasoning as the client database shim's former `pipelineOnlyWrites`
 * allowlist (gone now that clients send no event writes at all). It covered
 * `addOnlineOfflineToDatabase`, whose only 2 call sites are both
 * exclusively inside a pipeline-only flow -- but GPS/status/avatar/bio all
 * funnel through `runHandleUserUpdateFlow`, reached via `applyUser` from
 * many places (`src/api/user.js`, `src/api/friend.js`, `src/stores/
 * search.js`, `src/stores/photon.js`, not just `websocket.js`'s pipeline
 * handler), so a client-side "always no-op" allowlist isn't safe for
 * those -- it would silently drop legitimate feed writes triggered by
 * direct actions. `addFriendship`/`updateFriendship`/
 * `runDeleteFriendshipFlow` (`src/coordinators/friendRelationshipCoordinator.js`)
 * have the exact same shape: every connected client (and the server
 * itself) runs the real, unmodified `handlePipeline` -> `handleFriendAdd`
 * -> `addFriendship` against the same relayed `friend-add`/`friend-delete`
 * frame, and each independently decides "not yet in my local `friendLog`
 * map" and calls `database.addFriendLogHistory` -- one row per connected
 * client, found live (2026-09-06: a new friend showed up duplicated once
 * per connected client in Friend Log).
 *
 * Deduping here instead, by content rather than by caller, sidesteps that
 * entirely: a genuinely new event's content won't match a recent row and
 * still inserts normally, from any source. The existing `INSERT OR IGNORE`
 * in feed.js/friendLogHistory.js only catches byte-identical rows, but the
 * server-side and client-relayed writes for the *same* real event each
 * compute their own `created_at` independently (found live, 2026-08-18:
 * real duplicate rows in `feed_gps`/`feed_avatar` a few hundred ms to ~1s
 * apart), so that never fires for this case.
 *
 * The check is answered from memory, not from the table. Every write to these
 * tables goes through this wrapper, and the server is the only writer, so the
 * recent writes kept here are exactly the rows a lookup could match. It used to
 * be a `SELECT` that no index could serve (`ABS(strftime(...))` on
 * `created_at`), so each friend location/avatar/status/bio event read its
 * whole feed table on the event loop: 80-280 ms per event on a large database,
 * and several seconds when a burst of events arrived together.
 *
 * What the table scan bought and this does not: the memory starts empty, so
 * rows written before a restart (or by anything that bypasses this wrapper)
 * are invisible to it. A duplicate that repeats an event straddling a restart
 * is therefore written twice. The server is the only writer, so that is the
 * event in flight at restart and nothing else.
 *
 * Matching by caller. Each write knows who made it (`currentCaller()`: the
 * server, or one id per client page from `X-Vrcx-Client`). A write matches:
 *
 * 1. A recent write by the same caller whose `created_at` is within 10 s: the same flow run twice for one event; or
 * 2. Failing that, the oldest recent write (30 min) with the same content that this caller has not already been matched
 *    to, whatever its `created_at`: the same event, reported by another process.
 *
 * Rule 2 is what makes a client with a skewed clock, or one that handles a
 * relayed frame late (a device resumed from sleep), still collapse onto the
 * server's row: comparing the two `created_at` values, as the check used to,
 * stored every event twice once they were more than 10 s apart. Each caller
 * can be matched to a write once, so a real repeat (A to B, back, A to B
 * again) still gets its own row from every caller.
 *
 * It sits above the commit gate (`commit/gate.ts`), so a duplicate collapsed
 * here is never announced to clients.
 *
 * Clients no longer send these writes, but the check stays: an answer a client
 * fetched from VRChat and handed to the server is written on the server under
 * that client's id, beside the server's own write for the same event, and the
 * history above is why the two must collapse onto one row.
 */

import { currentCaller } from './rpc-caller.ts';

// Comfortably covers the sub-second gap observed between the two redundant
// writes for the same event, without being wide enough to ever merge two
// genuinely different real-world events for the same user.
const DEDUP_WINDOW_SECONDS = 10;

// How long a write is remembered, by the server's clock, for another caller to
// match it. The redundant writes for one event usually arrive within a second
// of each other, but a client that resumes from sleep handles the frames it
// buffered minutes later.
const RECENT_RETENTION_MS = 30 * 60 * 1000;

const DEDUP_CONFIGS: Record<
    string,
    {
        table: string;
        fields: (entry: Record<string, any>) => Record<string, unknown>;
        only?: (entry: Record<string, any>) => boolean;
        scope?: (entry: Record<string, any>) => Record<string, unknown>;
    }
> = {
    addGPSToDatabase: {
        table: 'feed_gps',
        fields: (entry) => ({
            location: entry.location,
            previous_location: entry.previousLocation
        })
    },
    addStatusToDatabase: {
        table: 'feed_status',
        // The descriptions too: a friend who changes only their status text
        // twice in a row keeps the same status pair, and the second change is
        // a real row, not a repeat of the first.
        fields: (entry) => ({
            status: entry.status,
            status_description: entry.statusDescription,
            previous_status: entry.previousStatus,
            previous_status_description: entry.previousStatusDescription
        })
    },
    addBioToDatabase: {
        table: 'feed_bio',
        fields: (entry) => ({
            bio: entry.bio,
            previous_bio: entry.previousBio
        })
    },
    addAvatarToDatabase: {
        table: 'feed_avatar',
        fields: (entry) => ({
            owner_id: entry.ownerId,
            current_avatar_image_url: entry.currentAvatarImageUrl
        })
    },
    addOnlineOfflineToDatabase: {
        table: 'feed_online_offline',
        fields: (entry) => ({
            type: entry.type,
            location: entry.location
        })
    },
    // `groupChange` notifications are synthesised locally by `applyGroup`
    // (`src/coordinators/groupCoordinator.js`) with a `Math.random()` id, on the
    // server and on every connected client, so `INSERT OR IGNORE` on the id never
    // collapses them. Real VRChat notifications carry server ids and are left alone.
    addNotificationToDatabase: {
        table: 'notifications',
        only: (entry) => entry.type === 'groupChange',
        scope: (entry) => ({ sender_user_id: entry.senderUserId }),
        fields: (entry) => ({
            type: entry.type,
            message: entry.message
        })
    },
    addFriendLogHistory: {
        table: 'friend_log_history',
        fields: (entry) => ({
            type: entry.type,
            display_name: entry.displayName,
            previous_display_name: entry.previousDisplayName,
            trust_level: entry.trustLevel,
            previous_trust_level: entry.previousTrustLevel
            // Not friend_number: each process counts friends itself, and a
            // client that missed one friend-add numbers the next one a step
            // behind the server.
        })
    }
};

/** The facade methods this module wraps. */
export const FEED_DEDUP_METHODS: readonly string[] = Object.keys(DEDUP_CONFIGS);

/** The `created_at` second, as SQLite's `strftime('%s', ...)` gives it; NaN if unparseable. */
function toSeconds(createdAt) {
    return Math.floor(Date.parse(createdAt) / 1000);
}

/**
 * The values are compared the way the old `column IS @param` did: `undefined`
 * and `null` are the same NULL (a user's first GPS entry has no
 * previous_location), and numbers are compared as text, since SQLite's `IS`
 * applied the column's affinity -- the literal 5 matched a TEXT column holding
 * '5'. Two callers (the pipeline and a client over RPC) can disagree about a
 * value's type for the same event.
 */
function normalise(value) {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'boolean') {
        // SQLite has no boolean type; it stores 1/0, and a TEXT column reads
        // them back as '1'/'0'.
        return value ? '1' : '0';
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value);
    }
    return value;
}

function dedupKey(table, scope, fields) {
    return JSON.stringify([table, Object.values(scope).map(normalise), Object.values(fields).map(normalise)]);
}

/**
 * Recent writes, keyed by table plus the scope and field values that must
 * match. Each record holds the callers matched to it so far, each with the
 * `created_at` second it sent, and the promise of the original write's result.
 * One per installation: tests reopen databases, which wraps the module-cached
 * facade again, and two layers sharing one memory would each wait on the
 * other's write.
 */
class RecentWrites {
    #byKey: Map<string, { writtenAt: number; callers: Map<string, number>; result: Promise<any> }[]> = new Map();
    #lastSweep = 0;

    /** Finds the write this one repeats, and records `caller` as matched to it. */
    find(key, seconds, caller, now) {
        this.#sweep(now);
        if (!Number.isFinite(seconds)) {
            // `strftime` gives NULL for an unparseable date, and NULL never matched.
            return null;
        }
        const records = (this.#byKey.get(key) ?? []).filter((record) => now - record.writtenAt < RECENT_RETENTION_MS);
        const sameCaller = records.find(
            (record) =>
                record.callers.has(caller) && Math.abs(record.callers.get(caller) - seconds) <= DEDUP_WINDOW_SECONDS
        );
        if (sameCaller) {
            return sameCaller;
        }
        const otherCaller = records.find((record) => !record.callers.has(caller));
        otherCaller?.callers.set(caller, seconds);
        return otherCaller ?? null;
    }

    add(key, record) {
        const records = this.#byKey.get(key);
        if (records) {
            records.push(record);
        } else {
            this.#byKey.set(key, [record]);
        }
    }

    remove(key, record) {
        const records = this.#byKey.get(key);
        const index = records?.indexOf(record) ?? -1;
        if (index !== -1) {
            records.splice(index, 1);
        }
    }

    #sweep(now) {
        if (now - this.#lastSweep < DEDUP_WINDOW_SECONDS * 1000) {
            return;
        }
        this.#lastSweep = now;
        for (const [key, records] of this.#byKey) {
            const kept = records.filter((record) => now - record.writtenAt < RECENT_RETENTION_MS);
            if (kept.length === 0) {
                this.#byKey.delete(key);
            } else if (kept.length !== records.length) {
                this.#byKey.set(key, kept);
            }
        }
    }
}

/**
 * @param database The real `database` facade
 */
export function installFeedDedup(database: Record<string, Function>, dbVars: { userPrefix: string }) {
    const recentWrites = new RecentWrites();
    for (const [method, config] of Object.entries(DEDUP_CONFIGS)) {
        const original = database[method].bind(database);
        database[method] = async function feedDedupWrapper(entry) {
            if (config.only && !config.only(entry)) {
                return original(entry);
            }
            const now = Date.now();
            const key = dedupKey(
                `${dbVars.userPrefix}_${config.table}`,
                config.scope?.(entry) ?? { user_id: entry.userId },
                config.fields(entry)
            );
            const seconds = toSeconds(entry.created_at);
            const caller = currentCaller();
            const existing = recentWrites.find(key, seconds, caller, now);
            if (existing) {
                let written;
                try {
                    written = await existing.result;
                } catch {
                    // The earlier write failed, so there is no row to point at.
                    return original(entry);
                }
                // Upstream's feed writes return the persisted row (with rowId) and
                // callers push it into the live feed store, so hand back the row
                // the other writer already inserted rather than undefined.
                if (config.table.startsWith('feed_') && written?.rowId) {
                    return { ...entry, rowId: written.rowId };
                }
                return undefined;
            }
            // Remembered before the write is awaited, so a duplicate that arrives
            // while it is in flight waits for it instead of writing again.
            const result = Promise.resolve().then(() => original(entry));
            const record = { writtenAt: now, callers: new Map([[caller, seconds]]), result };
            recentWrites.add(key, record);
            try {
                return await result;
            } catch (err) {
                recentWrites.remove(key, record);
                throw err;
            }
        };
    }
}
