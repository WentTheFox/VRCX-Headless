/**
 * The presence feed as `serve` runs it: fed by upstream's stores, and told of
 * their changes by watching them.
 */
import { watch } from 'vue';

import { createPresenceFeed, type PresenceFeed } from './presence.ts';

/** @param userStore Upstream's user store */
export async function startPresence(userStore: { currentUser: any }): Promise<PresenceFeed> {
    const [{ useLocationStore }, { worldRequest, instanceRequest, userRequest, avatarRequest }] = await Promise.all([
        import('../../vrcx-patched/src/stores/location.js'),
        import('../../vrcx-patched/src/api/index.ts')
    ]);
    const locationStore = useLocationStore();
    const playersHere = (location: string): number | null => {
        const { location: seen, playerList } = locationStore.lastLocation;
        return seen === location && playerList.size > 0 ? playerList.size : null;
    };
    const feed = createPresenceFeed({
        currentUser: () => userStore.currentUser,
        playersHere,
        fetchWorld: (worldId) => worldRequest.getWorld({ worldId }).then((args: any) => args.json),
        fetchProfile: () => userRequest.getSelfProfile().then((args: any) => args.json),
        fetchAvatar: (avatarId) => avatarRequest.getAvatar({ avatarId }).then((args: any) => args.json),
        saveStatus: (change) => userRequest.saveCurrentUser(change as any),
        fetchInstance: (worldId, instanceId) =>
            instanceRequest.getInstance({ worldId, instanceId }).then((args: any) => args.json)
    });
    const stopWatching = watch(
        () => {
            const user = userStore.currentUser;
            return JSON.stringify([
                user?.id,
                user?.displayName,
                user?.$locationTag ?? user?.location,
                user?.status,
                user?.statusDescription,
                user?.iconUrl,
                user?.userIcon,
                user?.profilePicOverride,
                user?.currentAvatar,
                user?.currentAvatarImageUrl,
                user?.currentAvatarThumbnailImageUrl,
                locationStore.lastLocation.location,
                locationStore.lastLocation.playerList.size
            ]);
        },
        () => feed.changed()
    );
    return {
        ...feed,
        stop() {
            stopWatching();
            feed.stop();
        }
    };
}
