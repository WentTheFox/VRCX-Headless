/**
 * Closes the open location when the game stops, at the game log's time.
 * Upstream does not annotate it.
 *
 * @upstream coordinators/locationCoordinator.js runLastLocationResetFlow
 * @contract existence-only
 */
export type RunLastLocationResetFlow = (gameLogDate?: string) => Promise<void>;
