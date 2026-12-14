/**
 * The settings-store actions whose side effects the server runs when it
 * applies a setting, beyond setting the field.
 */

/** @upstream stores/settings/general.js useGeneralSettingsStore().setLocalFavoriteFriendsGroups */
export type SetLocalFavoriteFriendsGroups = (value: string[]) => void;

/**
 * Rebuilds the local favourite friends after their groups change. Upstream
 * does not annotate it.
 *
 * @upstream stores/friend.js useFriendStore().updateLocalFavoriteFriends
 * @contract existence-only
 */
export type UpdateLocalFavoriteFriends = () => void;

/**
 * Upstream annotates its parameter without a type.
 *
 * @upstream stores/settings/discordPresence.js useDiscordPresenceSettingsStore().saveDiscordOption
 * @contract existence-only
 */
export type SaveDiscordOption = (configLabel?: string) => Promise<void>;

/**
 * Upstream annotates its parameter without a type.
 *
 * @upstream stores/updateLoop.js useUpdateLoopStore().setNextClearVRCXCacheCheck
 * @contract existence-only
 */
export type SetNextClearVRCXCacheCheck = (value: string[]) => void;
