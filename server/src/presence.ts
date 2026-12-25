/**
 * Where the signed-in account is and how it appears there, for the external API
 * (`GET /api/v1/presence` and its stream, decision record 0020). The feed holds
 * no connection to VRChat of its own: it reads upstream's stores, and is told
 * that they changed (`presence-watch.ts`).
 */
import { parseLocation } from '../../vrcx-patched/src/shared/utils/locationParser.js';
import { log } from './log.ts';

/** How long changes are gathered before subscribers hear of them, so a burst of joins is one message. */
export const PRESENCE_DELAY_MS = 2000;

export type PresenceWorld = {
    id: string;
    name: string | null;
    author: string | null;
    description: string | null;
    imageUrl: string | null;
    thumbnailUrl: string | null;
    capacity: number | null;
    recommendedCapacity: number | null;
    releaseStatus: string | null;
};

export type PresenceInstance = {
    id: string;
    location: string;
    type: string;
    groupId: string | null;
    region: string | null;
    playerCount: number | null;
    playerCountSource: 'game' | 'api' | null;
};

export type PresenceUser = {
    id: string;
    displayName: string;
    status: string;
    statusDescription: string;
    avatarImageUrl: string | null;
    avatarThumbnailUrl: string | null;
};

export type PresenceSnapshot = {
    version: 1;
    state: 'in_world' | 'offline';
    since: string | null;
    user: PresenceUser | null;
    world: PresenceWorld | null;
    instance: PresenceInstance | null;
};

export type PresenceSources = {
    /** Upstream's current user; anything without an `id` counts as signed out. */
    currentUser: () => any;
    /** The players the running game has seen in this instance, or null when no game log says. */
    playersHere: (location: string) => number | null;
    /** VRChat's (or the cache's) world object. */
    fetchWorld: (worldId: string) => Promise<any>;
    /** VRChat's instance object. */
    fetchInstance: (worldId: string, instanceId: string) => Promise<any>;
    now?: () => number;
    delayMs?: number;
};

export type PresenceListener = (snapshot: PresenceSnapshot) => void;

export type PresenceFeed = {
    current(): PresenceSnapshot;
    /** Calls `listener` whenever the snapshot differs from the one this listener last had. @returns Unsubscribes */
    subscribe(listener: PresenceListener): () => void;
    /** Something the snapshot reads may have changed. */
    changed(): void;
    stop(): void;
};

type Place = { location: string; parsed: any; since: string; world: any; apiCount: number | null };

function textOrNull(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function createPresenceFeed(sources: PresenceSources): PresenceFeed {
    const now = sources.now ?? Date.now;
    const subscribers = new Map<PresenceListener, string>();
    let place: Place | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;

    function lookUp(target: Place): void {
        const { worldId, instanceId } = target.parsed;
        const apply = (what: string, request: () => Promise<any>, use: (value: any) => void) => {
            void Promise.resolve()
                .then(request)
                .then((value) => {
                    // The account may have moved on while VRChat was answering.
                    if (place === target && value) {
                        use(value);
                        changed();
                    }
                })
                .catch((err) => log.warn(`Presence: could not look up the ${what}`, { message: err?.message }));
        };
        apply(
            'world',
            () => sources.fetchWorld(worldId),
            (world) => (target.world = world)
        );
        apply(
            'instance',
            () => sources.fetchInstance(worldId, instanceId),
            (instance) => (target.apiCount = numberOrNull(instance.userCount ?? instance.n_users))
        );
    }

    /** Moves `place` to where the current user is now. */
    function follow(user: any): void {
        const location: string = user?.id ? (user.$locationTag ?? user.location ?? '') : '';
        // Between two places the last one stands.
        if (location === 'traveling' || location === 'traveling:traveling') {
            return;
        }
        if (location === place?.location) {
            return;
        }
        const parsed = parseLocation(location);
        if (!parsed.isRealInstance || !parsed.worldId || !parsed.instanceId) {
            place = null;
            return;
        }
        place = { location, parsed, since: new Date(now()).toISOString(), world: null, apiCount: null };
        lookUp(place);
    }

    function current(): PresenceSnapshot {
        const user = sources.currentUser();
        follow(user);
        const snapshot: PresenceSnapshot = {
            version: 1,
            state: 'offline',
            since: null,
            user: user?.id
                ? {
                      id: user.id,
                      displayName: user.displayName ?? '',
                      status: user.status ?? '',
                      statusDescription: user.statusDescription ?? '',
                      avatarImageUrl: textOrNull(user.currentAvatarImageUrl),
                      avatarThumbnailUrl: textOrNull(user.currentAvatarThumbnailImageUrl)
                  }
                : null,
            world: null,
            instance: null
        };
        if (place === null) {
            return snapshot;
        }
        const { parsed, world } = place;
        const seen = sources.playersHere(place.location);
        const playerCount = seen ?? place.apiCount;
        return {
            ...snapshot,
            state: 'in_world',
            since: place.since,
            world: {
                id: parsed.worldId,
                name: textOrNull(world?.name),
                author: textOrNull(world?.authorName),
                description: textOrNull(world?.description),
                imageUrl: textOrNull(world?.imageUrl),
                thumbnailUrl: textOrNull(world?.thumbnailImageUrl),
                capacity: numberOrNull(world?.capacity),
                recommendedCapacity: numberOrNull(world?.recommendedCapacity),
                releaseStatus: textOrNull(world?.releaseStatus)
            },
            instance: {
                id: parsed.instanceName,
                location: place.location,
                type: parsed.accessTypeName,
                groupId: parsed.groupId,
                region: textOrNull(parsed.region),
                playerCount,
                playerCountSource: seen !== null ? 'game' : playerCount === null ? null : 'api'
            }
        };
    }

    function publish(): void {
        timer = null;
        const snapshot = current();
        const text = JSON.stringify(snapshot);
        for (const [listener, last] of subscribers) {
            if (last !== text) {
                subscribers.set(listener, text);
                listener(snapshot);
            }
        }
    }

    function changed(): void {
        if (stopped) {
            return;
        }
        // Follow at once, so `since` is when the account arrived and not when the message goes out.
        follow(sources.currentUser());
        timer ??= setTimeout(publish, sources.delayMs ?? PRESENCE_DELAY_MS);
        timer.unref?.();
    }

    return {
        current,
        changed,
        subscribe(listener) {
            const snapshot = current();
            subscribers.set(listener, JSON.stringify(snapshot));
            listener(snapshot);
            return () => void subscribers.delete(listener);
        },
        stop() {
            stopped = true;
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            subscribers.clear();
        }
    };
}
