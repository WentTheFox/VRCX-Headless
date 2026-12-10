/**
 * A device session left open across a restart: restored before the server
 * signs in, so the API path writes no world join of its own meanwhile, with
 * device requests held until its instance is rebuilt. The rebuild waits for
 * the friends list, which marks who in the instance is a friend; one made
 * without it (no sign-in at start-up, or the list was slow) is made again
 * once the list loads, while the session is still open, since the server's
 * own call of upstream's loader is kept from filling the friends in.
 */
import type { DeviceChannel } from '../device/channel.ts';
import type { DeviceEntry } from '../device/registry.ts';
import { log } from '../log.ts';
import type { DeviceIngest } from './device-ingest.ts';

/** Upstream's friends list, as the rebuild waits for it. */
export type FriendsList = {
    /** Resolves once the list has loaded, or after `timeoutMs`. @returns Whether it loaded */
    loaded(timeoutMs: number): Promise<boolean>;
    /** Calls `onLoaded` once, when the list has loaded: at once if it has. @returns A function that stops waiting */
    onLoaded(onLoaded: () => void): () => void;
};

/** How long a restored session's rebuild waits for the friends list. */
export const FRIENDS_WAIT_MS = 60_000;

export function createBootRestore(
    channel: DeviceChannel,
    ingest: () => DeviceIngest,
    friends: FriendsList,
    { friendsWaitMs = FRIENDS_WAIT_MS }: { friendsWaitMs?: number } = {}
) {
    let restored: DeviceEntry | null = null;
    const rebuilt = Promise.withResolvers<void>();
    let stopFriendsWait: (() => void) | null = null;
    const rebuild = async (device: DeviceEntry) => {
        try {
            await channel.inTurn(device.id, () => ingest().rebuildSession(device));
        } catch (err) {
            log.warn('Could not rebuild the instance of a device session left open', {
                deviceId: device.id,
                message: err instanceof Error ? err.message : String(err)
            });
        }
    };
    return {
        /** Restores a session stored open, and holds device requests until its rebuild. */
        async restoreAtBoot(): Promise<void> {
            restored = await ingest().restoreAtBoot(channel.registry);
            if (restored === null) {
                rebuilt.resolve();
                return;
            }
            // No line is processed before the instance it belongs to is back.
            channel.holdUntil(rebuilt.promise);
        },
        /** Rebuilds a restored session's instance, once start-up's sign-in has settled. */
        async rebuildAfterSignIn(signedIn: boolean): Promise<void> {
            if (restored === null) {
                return;
            }
            const device = restored;
            let withFriends = false;
            try {
                withFriends = signedIn && (await friends.loaded(friendsWaitMs));
                await rebuild(device);
            } finally {
                rebuilt.resolve();
            }
            if (!withFriends) {
                stopFriendsWait = friends.onLoaded(() => {
                    if (device.sessionOpen) {
                        void rebuild(device);
                    }
                });
            }
        },
        stop() {
            stopFriendsWait?.();
        }
    };
}
