import type { CurrentUser, PublicProfile, User } from 'vrchat';

import type { Json, VrcxCurrentUser, VrcxUser } from '../../../vrcx-patched/src/types/vrcx.d.ts';

/**
 * Upstream's user caches, which the server fills from the REST answers it
 * observes. The arguments are VRChat's JSON, typed as upstream types them;
 * the results are upstream's cached, reactive copies.
 */

/** @upstream coordinators/userCoordinator.js applyUser */
export type ApplyUser = (json: Json<User>) => VrcxUser;

/** @upstream coordinators/userCoordinator.js applyCurrentUser */
export type ApplyCurrentUser = (json: Json<CurrentUser>) => VrcxCurrentUser;

/** @upstream coordinators/userCoordinator.js applyPublicProfile */
export type ApplyPublicProfile = (
    json: Json<PublicProfile> & { $lastFetch?: number }
) => Json<PublicProfile> & { $lastFetch?: number };

/**
 * Records an incoming friend request VRChat hides from the notification list,
 * so a later accept is not taken for one the user sent. Added by a fork patch.
 *
 * @upstream coordinators/friendRelationshipCoordinator.js logPendingFriendRequestImport
 */
export type LogPendingFriendRequestImport = (userId: string, displayName: string, createdAt?: string) => void;

/**
 * Finds a cached user by display name: a rebuilt player's id when its stored
 * row has none, as upstream's player-list loader does.
 *
 * @upstream shared/utils/user.js findUserByDisplayName
 * @contract existence-only
 */
export type FindUserByDisplayName = (
    cachedUsers: Map<string, any>,
    displayName: string,
    cachedUserIdsByDisplayName?: Map<string, Set<string>>
) => { id?: string } | undefined;
