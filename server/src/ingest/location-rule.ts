/**
 * The `location` argument ingest passes to upstream's `addGameLogEntry`,
 * copied from the two private functions that call it upstream
 * (`src/coordinators/gameLogCoordinator.js` at upstream's pin):
 *
 * - `processGameLogEvent`, the live path: the store's current location, read before the line runs.
 * - `updateGameLog`, the start-up replay: a location carried from line to line, taken from each `location` line before
 *   that line runs.
 *
 * `server/test/contract/ingest-location.test.ts` hashes both functions, so a
 * change upstream fails until this copy is checked against it.
 */

/** The parsed line, as `parseRawGameLog` returns it. */
export type ParsedLine = { type: string; location?: string; [key: string]: unknown };

/** While a session is running: the shared store's location. */
export function liveLocation(lastLocation: { location?: string } | null | undefined): string {
    return lastLocation?.location ?? '';
}

/** With no session open: the replay's carried location, moved on by a `location` line before it runs. */
export function replayLocation(carried: string | null | undefined, gameLog: ParsedLine): string {
    if (gameLog.type === 'location') {
        return gameLog.location ?? '';
    }
    return carried ?? '';
}
