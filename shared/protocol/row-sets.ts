/**
 * Which table a pushed row, or a row of a table lookup, belongs to. A row's
 * key is its table and its `rowId`: every feed and game-log table has its own
 * id sequence, and one feed lookup returns rows of five tables.
 *
 * Pushed rows name their set, which names one table. Lookup rows carry a
 * `type`, either a literal the query selects (`'GPS' AS type`) or a stored
 * column (`type`, `resource_type`). `server/test/contract/row-router.test.ts`
 * fails on a `type` upstream's lookups produce that is not listed here.
 */
import type { RowSetType } from './messages.ts';

export const ROW_SET_TABLES: Readonly<Record<RowSetType, string>> = Object.freeze({
    'feed.gps': 'feed_gps',
    'feed.status': 'feed_status',
    'feed.bio': 'feed_bio',
    'feed.avatar': 'feed_avatar',
    'feed.onlineOffline': 'feed_online_offline',
    'gamelog.location': 'gamelog_location',
    'gamelog.joinLeave': 'gamelog_join_leave',
    'gamelog.portalSpawn': 'gamelog_portal_spawn',
    'gamelog.videoPlay': 'gamelog_video_play',
    'gamelog.resourceLoad': 'gamelog_resource_load',
    'gamelog.event': 'gamelog_event',
    'gamelog.external': 'gamelog_external'
});

/**
 * The fields of a writer's entry each set's table stores, as upstream's
 * writer binds them. A pushed row carries these, its `rowId` and its `type`,
 * and nothing else: for a client's write the returned object is what the
 * client sent, and other keys must not reach other sessions.
 * `server/test/contract/row-router.test.ts` compares them with the writers.
 */
export const ROW_SET_FIELDS: Readonly<Record<RowSetType, readonly string[]>> = Object.freeze({
    'feed.gps': [
        'created_at',
        'userId',
        'displayName',
        'location',
        'worldName',
        'previousLocation',
        'time',
        'groupName'
    ],
    'feed.status': [
        'created_at',
        'userId',
        'displayName',
        'status',
        'statusDescription',
        'previousStatus',
        'previousStatusDescription'
    ],
    'feed.bio': ['created_at', 'userId', 'displayName', 'bio', 'previousBio', 'bioLinks', 'previousBioLinks'],
    'feed.avatar': [
        'created_at',
        'userId',
        'displayName',
        'ownerId',
        'avatarName',
        'currentAvatarImageUrl',
        'currentAvatarThumbnailImageUrl',
        'previousCurrentAvatarImageUrl',
        'previousCurrentAvatarThumbnailImageUrl'
    ],
    'feed.onlineOffline': ['created_at', 'userId', 'displayName', 'type', 'location', 'worldName', 'time', 'groupName'],
    'gamelog.location': ['created_at', 'location', 'worldId', 'worldName', 'time', 'groupName'],
    'gamelog.joinLeave': ['created_at', 'type', 'displayName', 'location', 'userId', 'time'],
    'gamelog.portalSpawn': ['created_at', 'displayName', 'location', 'userId', 'instanceId', 'worldName'],
    'gamelog.videoPlay': ['created_at', 'videoUrl', 'videoName', 'videoId', 'location', 'displayName', 'userId'],
    'gamelog.resourceLoad': ['created_at', 'resourceUrl', 'type', 'location'],
    'gamelog.event': ['created_at', 'data'],
    'gamelog.external': ['created_at', 'message', 'displayName', 'userId', 'location']
});

/**
 * A pushed row as the table stores it: the set's fields and `rowId`, and the
 * entry's `type` when it is one a lookup of that table produces (the feed
 * and game-log stores read it; most tables imply it rather than store it).
 */
export function storedRow(set: RowSetType, row: Record<string, unknown>): Record<string, unknown> {
    const stored: Record<string, unknown> = {};
    for (const field of ROW_SET_FIELDS[set]) {
        if (Object.hasOwn(row, field)) {
            stored[field] = row[field];
        }
    }
    stored['rowId'] = row['rowId'];
    if (lookupRowTable(row['type']) === ROW_SET_TABLES[set]) {
        stored['type'] = row['type'];
    }
    return stored;
}

/** A lookup row's `type`, to the table it came from (without the per-user prefix the feed tables carry). */
export const LOOKUP_TYPE_TABLES: Readonly<Record<string, string>> = Object.freeze({
    GPS: 'feed_gps',
    Status: 'feed_status',
    Bio: 'feed_bio',
    Avatar: 'feed_avatar',
    Online: 'feed_online_offline',
    Offline: 'feed_online_offline',
    Location: 'gamelog_location',
    OnPlayerJoined: 'gamelog_join_leave',
    OnPlayerLeft: 'gamelog_join_leave',
    PortalSpawn: 'gamelog_portal_spawn',
    VideoPlay: 'gamelog_video_play',
    StringLoad: 'gamelog_resource_load',
    ImageLoad: 'gamelog_resource_load',
    Event: 'gamelog_event',
    External: 'gamelog_external'
});

/** The table a lookup row came from, or undefined for a `type` no lookup produces. */
export function lookupRowTable(type: unknown): string | undefined {
    return typeof type === 'string' && Object.hasOwn(LOOKUP_TYPE_TABLES, type) ? LOOKUP_TYPE_TABLES[type] : undefined;
}
