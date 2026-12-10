/**
 * The game-log rows a desktop's lines add, as upstream's handlers write them,
 * for the tests that compare what a server stored with what it should have.
 */
import type { DeviceLine } from './device-types.ts';

/** The game-log table each line type is stored in. */
export const TABLE_OF: Record<string, string> = {
    location: 'gamelog_location',
    'player-joined': 'gamelog_join_leave',
    'player-left': 'gamelog_join_leave',
    'portal-spawn': 'gamelog_portal_spawn',
    'video-play': 'gamelog_video_play',
    'resource-load-string': 'gamelog_resource_load',
    'resource-load-image': 'gamelog_resource_load',
    event: 'gamelog_event'
};

/**
 * The rows `lines` add to each table, from a server with none of them stored, as upstream's handlers write them:
 *
 * - A play closes at a `location` or `location-destination` line, at `vrc-quit`, at a change of log file, and at the end
 *   when `closeAtEnd` (the game reported stopped, or a replay that ends with it not running); players still present
 *   then get a "left" row each;
 * - A `player-left` line has a row only for a player still present;
 * - A `video-play` line repeating the last video's URL since the last close writes nothing;
 * - Resource loads are stored only with `VRCX_logResourceLoad` on, which is off by default.
 */
export function expectedRows(lines: DeviceLine[], { closeAtEnd = false } = {}): Record<string, number> {
    const counts: Record<string, number> = Object.fromEntries(Object.values(TABLE_OF).map((table) => [table, 0]));
    let present = new Set<string>();
    let lastVideo = '';
    let file: string | undefined;
    const close = () => {
        counts.gamelog_join_leave += present.size;
        present = new Set();
        lastVideo = '';
    };
    for (const line of lines) {
        if (file !== undefined && line[0] !== file) {
            close();
        }
        file = line[0];
        switch (line[2]) {
            case 'location':
                close();
                counts.gamelog_location++;
                break;
            case 'location-destination':
            case 'vrc-quit':
                close();
                break;
            case 'player-joined':
                present.add(line[4]);
                counts.gamelog_join_leave++;
                break;
            case 'player-left':
                if (present.delete(line[4])) {
                    counts.gamelog_join_leave++;
                }
                break;
            case 'portal-spawn':
                counts.gamelog_portal_spawn++;
                break;
            case 'video-play': {
                const url = decodeURI(line[3]);
                if (url !== lastVideo) {
                    lastVideo = url;
                    counts.gamelog_video_play++;
                }
                break;
            }
            case 'event':
                counts.gamelog_event++;
                break;
        }
    }
    if (closeAtEnd) {
        close();
    }
    return counts;
}
