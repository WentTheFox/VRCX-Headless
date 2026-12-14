/**
 * Upstream's game-log entry points, as device ingest will call them: parse a
 * raw line, then store and apply it, on the server's own queue rather than
 * upstream's, whose promise resolves even when the row was not stored.
 */

/**
 * Stores one parsed game-log entry and applies it to the stores.
 *
 * @upstream coordinators/gameLogCoordinator.js addGameLogEntry
 */
export type AddGameLogEntry = (gameLog: object, location: string) => Promise<void>;

/**
 * Turns a raw `LogWatcher` line into the entry `addGameLogEntry` takes.
 * Upstream does not annotate it.
 *
 * @upstream services/gameLog.js default.parseRawGameLog
 * @contract existence-only
 */
export type ParseRawGameLog = (dt: string, type: string, args: string[]) => object;

/**
 * Saves the "Now Playing" memory a device line's retry reads: the row it
 * last stored, whose title it marks filled in before the write, and the
 * players it follows. Added by a patch; returns the function that puts it back.
 *
 * @upstream stores/gameLog/index.js useGameLogStore().saveNowPlayingMemory
 */
export type SaveNowPlayingMemory = () => () => void;
