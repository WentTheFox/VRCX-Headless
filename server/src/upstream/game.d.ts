/**
 * Applies the game and SteamVR running flags a desktop reports.
 *
 * @upstream coordinators/gameCoordinator.js runUpdateIsGameRunningFlow
 */
export type RunUpdateIsGameRunningFlow = (isGameRunning: boolean, isSteamVRRunning: boolean) => Promise<void>;
