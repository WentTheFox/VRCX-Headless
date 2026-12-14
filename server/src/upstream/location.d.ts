/**
 * Closes the open location when the game stops, at the game log's time.
 * Upstream does not annotate it.
 *
 * @upstream coordinators/locationCoordinator.js runLastLocationResetFlow
 * @contract existence-only
 */
export type RunLastLocationResetFlow = (gameLogDate?: string) => Promise<void>;

/**
 * Applies `lastLocation` to the current user's location, after a session's
 * instance is rebuilt from the stored rows. Upstream does not annotate it.
 *
 * @upstream coordinators/locationCoordinator.js runUpdateCurrentUserLocationFlow
 * @contract existence-only
 */
export type RunUpdateCurrentUserLocationFlow = () => void;

/**
 * What upstream's player-list loader tells the stores once a rebuilt
 * instance is in place: the current instance's world and user list, and the
 * open dialogs. Upstream does not annotate them.
 *
 * @upstream stores/instance.js useInstanceStore().updateCurrentInstanceWorld
 * @contract existence-only
 */
export type UpdateCurrentInstanceWorld = () => void;

/**
 * @upstream stores/instance.js useInstanceStore().getCurrentInstanceUserList
 * @contract existence-only
 */
export type GetCurrentInstanceUserList = () => void;

/**
 * @upstream stores/instance.js useInstanceStore().applyWorldDialogInstances
 * @contract existence-only
 */
export type ApplyWorldDialogInstances = () => void;

/**
 * @upstream stores/instance.js useInstanceStore().applyGroupDialogInstances
 * @contract existence-only
 */
export type ApplyGroupDialogInstances = (inputInstances?: unknown) => void;

/**
 * @upstream stores/vr.js useVrStore().updateVRLastLocation
 * @contract existence-only
 */
export type UpdateVRLastLocation = () => void;

/**
 * @upstream stores/user.js useUserStore().applyUserDialogLocation
 * @contract existence-only
 */
export type ApplyUserDialogLocation = (updateInstanceOccupants?: boolean) => void;
