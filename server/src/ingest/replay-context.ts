/**
 * A device's replay context: the location, its log file and the player list
 * its lines leave, kept apart from the shared `locationStore.lastLocation`
 * while the device has no session open. An open session's lines run in the
 * shared value itself, as upstream's live path does.
 *
 * The API path keeps writing the shared value while no session is open (a
 * `user-location` frame runs `runSetCurrentUserLocationFlow`, which sets
 * `lastLocation` from the API). Sharing it, a replay's player list would sit
 * under the API's location, and a later replayed line would stamp the past
 * instance's rows with it. Upstream's handlers read and write `lastLocation`
 * themselves, so for each such line the shared value is saved, the device's
 * context installed in its place, the line run, the result copied back, and
 * the shared value restored, with the travel destination the end of an
 * instance clears. Lines of every device take turns here, and the
 * pipeline's frames are held while one runs, so nothing else sees the
 * device's context.
 */
import type { ReplayContext } from '../device/store.ts';

/** The part of upstream's location store a replay uses. */
export type LocationStoreLike = {
    lastLocation: any;
    setLastLocation(value: unknown): void;
    /** Set by a line run with the game running; restored after it, and not kept with the context */
    lastLocationDestination?: string;
    lastLocationDestinationTime?: number;
    setLastLocationDestination?(value: string): void;
    setLastLocationDestinationTime?(value: number): void;
};

type Player = { displayName?: string; userId?: string; joinTime?: number; lastAvatar?: string };

/** The context as upstream's `lastLocation` holds it. */
export function toLastLocation(context: ReplayContext | null) {
    const players = (context?.players ?? []) as Player[];
    const friends = new Set(context?.friends ?? []);
    const entries = players.map((player): [string, Player] => [player.userId ?? '', { ...player }]);
    return {
        date: context?.date ?? null,
        location: context?.location ?? '',
        name: context?.name ?? '',
        playerList: new Map(entries),
        friendList: new Map(entries.filter(([id]) => friends.has(id)))
    };
}

/** Upstream's `lastLocation` as a stored context, plain JSON. */
export function fromLastLocation(lastLocation: any, file: string | null): ReplayContext {
    const players = [...(lastLocation?.playerList?.values?.() ?? [])].map((player: Player) => ({
        displayName: player.displayName ?? '',
        userId: player.userId ?? '',
        joinTime: player.joinTime ?? 0,
        lastAvatar: player.lastAvatar ?? ''
    }));
    return {
        location: lastLocation?.location ?? '',
        name: lastLocation?.name ?? '',
        date: typeof lastLocation?.date === 'number' ? lastLocation.date : null,
        file,
        players,
        friends: [...(lastLocation?.friendList?.keys?.() ?? [])]
    };
}

/** An empty context: what "clear without writing" leaves, setting the empty location and player list directly. */
export function emptyReplayContext(file: string | null = null): ReplayContext {
    return { location: '', name: '', date: null, file, players: [], friends: [] };
}

/** Clears `lastLocation` without writing: the empty location and player list, set directly. */
export function clearLastLocation(locationStore: LocationStoreLike): void {
    locationStore.setLastLocation(toLastLocation(emptyReplayContext()));
}

/**
 * Saves the shared `lastLocation` and travel destination, for a line run in
 * an open session: the returned function puts back a fresh copy, so a line
 * that fails is tried again, or skipped, from the state before it.
 */
export function saveLastLocation(locationStore: LocationStoreLike): () => void {
    const saved = fromLastLocation(locationStore.lastLocation, null);
    const date = locationStore.lastLocation?.date ?? null;
    const destination = locationStore.lastLocationDestination;
    const destinationTime = locationStore.lastLocationDestinationTime;
    return () => {
        locationStore.setLastLocation({ ...toLastLocation(saved), date });
        locationStore.setLastLocationDestination?.(destination);
        locationStore.setLastLocationDestinationTime?.(destinationTime);
    };
}

let turn: Promise<unknown> = Promise.resolve();

/**
 * Runs `fn` in the turn every device's lines take, so a line of an open
 * session never runs while another installs its replay context.
 */
export function inReplayTurn<T>(fn: () => Promise<T>): Promise<T> {
    const result = turn.then(fn, fn);
    turn = result.catch(() => undefined);
    return result;
}

/**
 * Runs `fn` with `context` installed as the shared `lastLocation`, one call at
 * a time across every device.
 *
 * @param context The context the line starts from; not changed
 * @param file The log file the line came from, kept with the context
 * @returns `fn`'s result and the context the line left, which is the saved
 *   context unchanged when `fn` throws (the caller restores from its record)
 */
export function runInReplayContext<T>(
    locationStore: LocationStoreLike,
    context: ReplayContext | null,
    file: string | null,
    fn: () => Promise<T>
): Promise<{ result: T; context: ReplayContext }> {
    const run = async () => {
        const shared = locationStore.lastLocation;
        const destination = locationStore.lastLocationDestination;
        const destinationTime = locationStore.lastLocationDestinationTime;
        locationStore.setLastLocation(toLastLocation(context));
        try {
            const result = await fn();
            return { result, context: fromLastLocation(locationStore.lastLocation, file) };
        } finally {
            locationStore.setLastLocation(shared);
            // A world change with the game running clears the destination; it is the API path's.
            locationStore.setLastLocationDestination?.(destination);
            locationStore.setLastLocationDestinationTime?.(destinationTime);
        }
    };
    return inReplayTurn(run);
}
