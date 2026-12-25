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
    /** The picture the account shows on its VRChat profile, which need not be of the avatar it wears. */
    profilePictureUrl: string | null;
    /** The worn avatar. The name is null until VRChat has answered, and where it won't say. */
    avatarId: string | null;
    avatarName: string | null;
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

/** VRChat's names for the statuses an account can choose. */
export const STATUSES = ['join me', 'active', 'ask me', 'busy'] as const;
/** VRChat's limit on the custom status text. */
export const STATUS_DESCRIPTION_MAX = 32;
/** How many status changes are passed to VRChat per minute, so a looping automation can't burn the account's limit. */
export const STATUS_WRITES_PER_MINUTE = 10;

export type StatusChange = { status?: string; statusDescription?: string };
export type StatusOutcome = 'saved' | 'unchanged' | 'signed_out' | 'limited';

export type PresenceSources = {
    /** Upstream's current user; anything without an `id` counts as signed out. */
    currentUser: () => any;
    /** The players the running game has seen in this instance, or null when no game log says. */
    playersHere: (location: string) => number | null;
    /** VRChat's (or the cache's) world object. */
    fetchWorld: (worldId: string) => Promise<any>;
    /** The account's own VRChat profile, where the picture it chose is. */
    fetchProfile: (userId: string) => Promise<any>;
    /** VRChat's avatar object. */
    fetchAvatar: (avatarId: string) => Promise<any>;
    /** Changes the account's own status at VRChat, and updates upstream's current user with the answer. */
    saveStatus: (change: StatusChange) => Promise<unknown>;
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
    /** Changes the status, the custom status text, or both. Rejects when VRChat refuses. */
    setStatus(change: StatusChange): Promise<StatusOutcome>;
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
    /** The chosen picture, and what the account looked like when the profile was last asked for. */
    let profile = { userId: '', asked: '', iconUrl: null as string | null };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    let avatar = { id: '', name: null as string | null };
    /** When the status changes of the last minute were sent. */
    let writes: number[] = [];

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

    /**
     * Asks for the profile again when the account, its picture fields or its place changes. A picture chosen
     * on the website may change none of the fields, so moving to another instance is what catches that.
     */
    function lookUpProfile(user: any): void {
        if (!user?.id) {
            return;
        }
        const asked = JSON.stringify([user.iconUrl, user.userIcon, user.profilePicOverride, place?.location]);
        if (user.id === profile.userId && asked === profile.asked) {
            return;
        }
        // The last picture stands until VRChat answers, unless it is another account's.
        const target = { userId: user.id, asked, iconUrl: user.id === profile.userId ? profile.iconUrl : null };
        profile = target;
        void Promise.resolve()
            .then(() => sources.fetchProfile(target.userId))
            .then((value) => {
                if (profile === target && value) {
                    target.iconUrl = textOrNull(value.iconUrl);
                    changed();
                }
            })
            .catch((err) => log.warn('Presence: could not look up the profile', { message: err?.message }));
    }

    /** The profile's picture, else what the user object has, in the order of upstream's `userImageFull`. */
    function profilePicture(user: any): string | null {
        return textOrNull(
            profile.iconUrl || user.iconUrl || user.userIcon || user.profilePicOverride || user.currentAvatarImageUrl
        );
    }

    function lookUpAvatar(user: any): void {
        const avatarId: string = user?.id ? (user.currentAvatar ?? '') : '';
        if (avatarId === avatar.id) {
            return;
        }
        const target = { id: avatarId, name: null as string | null };
        avatar = target;
        if (!avatarId) {
            return;
        }
        void Promise.resolve()
            .then(() => sources.fetchAvatar(avatarId))
            .then((value) => {
                if (avatar === target && value) {
                    target.name = textOrNull(value.name);
                    changed();
                }
            })
            .catch((err) => log.warn('Presence: could not look up the avatar', { message: err?.message }));
    }

    function current(): PresenceSnapshot {
        const user = sources.currentUser();
        follow(user);
        lookUpProfile(user);
        lookUpAvatar(user);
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
                      profilePictureUrl: profilePicture(user),
                      avatarId: textOrNull(user.currentAvatar),
                      avatarName: avatar.name,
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
        const user = sources.currentUser();
        follow(user);
        lookUpProfile(user);
        lookUpAvatar(user);
        timer ??= setTimeout(publish, sources.delayMs ?? PRESENCE_DELAY_MS);
        timer.unref?.();
    }

    async function setStatus(change: StatusChange): Promise<StatusOutcome> {
        const user = sources.currentUser();
        if (!user?.id) {
            return 'signed_out';
        }
        if (Object.entries(change).every(([field, value]) => user[field] === value)) {
            return 'unchanged';
        }
        const time = now();
        writes = writes.filter((sent) => time - sent < 60_000);
        if (writes.length >= STATUS_WRITES_PER_MINUTE) {
            return 'limited';
        }
        writes.push(time);
        await sources.saveStatus(change);
        changed();
        return 'saved';
    }

    return {
        current,
        changed,
        setStatus,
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
