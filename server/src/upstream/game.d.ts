/**
 * Applies the game and SteamVR running flags a desktop reports.
 *
 * @upstream coordinators/gameCoordinator.js runUpdateIsGameRunningFlow
 */
export type RunUpdateIsGameRunningFlow = (isGameRunning: boolean, isSteamVRRunning: boolean) => Promise<void>;

/**
 * Sets the game-running flag alone, without the flow: a device session left
 * open across a server restart.
 *
 * @upstream stores/game.js useGameStore().setIsGameRunning
 */
export type SetIsGameRunning = (value: boolean) => void;

/**
 * Records the last session's length, measured to the time the device saw
 * the game stop rather than to the server's clock.
 *
 * @upstream stores/game.js useGameStore().setLastSession
 */
export type SetLastSession = (durationMs: number, offlineTimestamp: number) => void;
