/**
 * Upstream's user caches, which the server fills from the REST answers it
 * observes. The arguments are VRChat's JSON; the results are upstream's
 * cached, reactive copies.
 */

/** @upstream coordinators/userCoordinator.js applyUser */
export type ApplyUser = (json: object) => object;

/** @upstream coordinators/userCoordinator.js applyCurrentUser */
export type ApplyCurrentUser = (json: object) => object;

/** @upstream coordinators/userCoordinator.js applyPublicProfile */
export type ApplyPublicProfile = (json: object) => object;

/**
 * Records an incoming friend request VRChat hides from the notification list,
 * so a later accept is not taken for one the user sent. Added by a fork patch.
 *
 * @upstream coordinators/friendRelationshipCoordinator.js logPendingFriendRequestImport
 */
export type LogPendingFriendRequestImport = (userId: string, displayName: string, createdAt?: string) => void;
