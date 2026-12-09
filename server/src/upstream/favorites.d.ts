/**
 * Reloads upstream's favourites after the server writes one, so every store
 * that reads them sees the change.
 */

/** @upstream coordinators/favoriteCoordinator.js getLocalFriendFavorites */
export type GetLocalFriendFavorites = () => Promise<void>;

/** @upstream coordinators/favoriteCoordinator.js getLocalWorldFavorites */
export type GetLocalWorldFavorites = () => Promise<void>;

/** @upstream coordinators/favoriteCoordinator.js getLocalAvatarFavorites */
export type GetLocalAvatarFavorites = () => Promise<void>;

/** @upstream coordinators/favoriteCoordinator.js refreshFavorites */
export type RefreshFavorites = () => void;
