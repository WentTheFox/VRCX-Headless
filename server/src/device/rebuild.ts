/**
 * Rebuilds the instance of a session the server did not watch from the start
 * (after a restart, or when a session opens from a start the database already
 * holds) from the game-log rows a device's log wrote.
 *
 * Upstream's own loader, `tryLoadPlayerList`, cannot serve the server: it
 * reads `getGamelogDatabase`, at most `maxTableSize` rows (500 by default)
 * from the last day across every game-log table, so a busy instance
 * overflows it and a session older than a day is not found at all; it skips
 * the rebuild when the location is the oldest row it read; and it returns at
 * once when the game is not running, so it cannot fill a replay. The server's
 * own calls of `getGamelogDatabase` therefore get no rows
 * (`server-player-list.ts`), and this query takes its place:
 *
 * - The newest `gamelog_location` row a device's log wrote, skipping the world joins the API path stamped with the
 *   server's clock (`device_api_location`, as the unseen-device cursor does);
 * - Then every `gamelog_join_leave` row for that location at or after it, in id order, with no row limit and no date
 *   window;
 * - Both only up to the device's cursor: the rows of lines the server has processed. The server is the one writer of
 *   game-log rows, so that is every row a device's log wrote; a row of a desktop that wrote its own (a release before
 *   the server stored them) can be ahead of the lines the server has reached, and a line rebuilt from a row and then
 *   processed again would end its own instance.
 *
 * A session the server was following when it stopped does not need the
 * rows: its device's saved context, written with the cursor in one
 * statement, holds the player list as the last processed line left it
 * (`contextFromSaved`). The rows cannot always say: upstream's unique key
 * (`created_at`, `type`, `display_name`) drops a second "left" row of one
 * player in one second, so a leave, a rejoin and a leave in that second read
 * as a player still there, whom the instance's end would give a "left" row an
 * uninterrupted run does not write. The rows serve a session opened from a
 * start the database already holds, whose saved context is another play's,
 * and a context saved before it held a visit.
 *
 * The player list is then what `tryLoadPlayerList` makes of those rows
 * (`src/coordinators/gameLogCoordinator.js`): a join adds the player, with
 * the user id found by display name when the row has none, a leave removes
 * them. The result is a replay context, so a replay can take it as it is and
 * a session installs it as upstream's `lastLocation`.
 */
import type { SQLiteContract } from '../db/database.ts';
import type { ReplayContext } from './store.ts';

/** What the rebuild reads of the server's stores: who is a friend, and a user id for a display name. */
export type PlayerResolver = {
    isFriend(userId: string): boolean;
    userIdByName(displayName: string): string;
};

export type SessionRows = {
    location: { createdAt: string; location: string; worldName: string } | null;
    joinLeave: { createdAt: string; type: string; displayName: string; userId: string }[];
};

/**
 * SQL that holds for a row stamped before the end of the cursor's second.
 * The rows' times and the cursor's are compared as times, not as text: a row
 * keeps its line's milliseconds, and an API row the server's own.
 */
export const BEFORE_CURSOR_END = 'julianday(created_at) < julianday(@cursor) + 1.0 / 86400';

/**
 * The rows a session's instance is rebuilt from.
 *
 * @param cursor The device's cursor second; null when the server has processed none of its lines, and there is nothing
 *   to rebuild
 */
export async function readSessionRows(sql: SQLiteContract, cursor: string | null): Promise<SessionRows> {
    if (cursor === null) {
        return { location: null, joinLeave: [] };
    }
    const locations = await sql.Execute(
        'SELECT created_at, location, world_name FROM gamelog_location WHERE NOT EXISTS (SELECT 1 FROM ' +
            'device_api_location AS api WHERE api.kind = @kind AND api.id = gamelog_location.id AND ' +
            `api.created_at = gamelog_location.created_at) AND ${BEFORE_CURSOR_END} ORDER BY id DESC LIMIT 1`,
        { '@kind': 'apiLocation', '@cursor': cursor }
    );
    if (locations.length === 0) {
        return { location: null, joinLeave: [] };
    }
    const [createdAt, location, worldName] = locations[0];
    const rows = await sql.Execute(
        'SELECT created_at, type, display_name, user_id FROM gamelog_join_leave ' +
            `WHERE location = @location AND created_at >= @createdAt AND ${BEFORE_CURSOR_END} ORDER BY id`,
        { '@location': location, '@createdAt': createdAt, '@cursor': cursor }
    );
    return {
        location: { createdAt, location, worldName: worldName ?? '' },
        joinLeave: rows.map(([at, type, displayName, userId]) => ({
            createdAt: at,
            type,
            displayName: displayName ?? '',
            userId: userId ?? ''
        }))
    };
}

/** The instance and player list the rows describe, or null when no device's log has a location. */
export function contextFromRows(
    rows: SessionRows,
    resolver: PlayerResolver,
    file: string | null = null
): ReplayContext | null {
    if (rows.location === null) {
        return null;
    }
    const players = new Map<string, { displayName: string; userId: string; joinTime: number; lastAvatar: string }>();
    for (const row of rows.joinLeave) {
        const userId = row.userId || resolver.userIdByName(row.displayName);
        if (row.type === 'OnPlayerJoined') {
            players.set(userId, {
                displayName: row.displayName,
                userId,
                joinTime: Date.parse(row.createdAt),
                lastAvatar: ''
            });
        } else if (row.type === 'OnPlayerLeft') {
            players.delete(userId);
        }
    }
    const list = [...players.values()];
    return {
        location: rows.location.location,
        name: rows.location.worldName,
        date: Date.parse(rows.location.createdAt),
        file,
        players: list,
        friends: list.filter((player) => resolver.isFriend(player.userId)).map((player) => player.userId),
        // The visit is still running: an API world join to it is matched once it ends.
        visit: { location: rows.location.location, from: rows.location.createdAt }
    };
}

/**
 * The instance a session's saved context holds, with who is a friend read again, or null when the context cannot
 * serve: it holds no instance, or was saved before contexts held a visit.
 */
export function contextFromSaved(
    saved: ReplayContext | null | undefined,
    resolver: PlayerResolver,
    file: string | null = null
): ReplayContext | null {
    if (!saved?.location || saved.visit === undefined || !Array.isArray(saved.players)) {
        return null;
    }
    const players = (
        saved.players as { displayName?: string; userId?: string; joinTime?: number; lastAvatar?: string }[]
    ).map((player) => ({
        displayName: player.displayName ?? '',
        userId: player.userId ?? '',
        joinTime: player.joinTime ?? 0,
        lastAvatar: player.lastAvatar ?? ''
    }));
    return {
        location: saved.location,
        name: saved.name ?? '',
        date: saved.date ?? null,
        file,
        players,
        friends: players.filter((player) => resolver.isFriend(player.userId)).map((player) => player.userId),
        visit: saved.visit
    };
}
