/** @upstream coordinators/groupCoordinator.js applyGroup */
export type ApplyGroup = (json: object) => object;

/**
 * Applies a page of the current user's groups. Upstream does not annotate it.
 *
 * @upstream coordinators/groupCoordinator.js handleGroupList
 * @contract existence-only
 */
export type HandleGroupList = (args: { json: object[] }) => void;
