/**
 * The `/api/v1/*` route table: the single source of truth for the external
 * API. `./public-api.ts` dispatches from it and `buildOpenApiSpec()` generates
 * the OpenAPI document from it (served at `/api/v1/openapi.json`, committed as
 * `docs/openapi.json`, kept honest by `test/openapi.test.ts`). Add a route by
 * adding an entry here; nothing else describes the API.
 */
import { getDiscordId } from './discord-ids.ts';
import type { PresenceFeed } from './presence.ts';
import { log } from './log.ts';
import { STATUS_DESCRIPTION_MAX, STATUSES, type StatusChange } from './presence.ts';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const FRIEND_STATES = ['online', 'active', 'offline'];

/**
 * The best full-size picture the cache has for a user. The first three keep the preference order of `userImageFull`
 * in `src/shared/utils/user.js`; the rest are fallbacks, so a user the app shows a picture for (its `userImage()` also
 * reads `iconUrl`/`thumbnailUrl` and the thumbnail) is not reported as having none just because VRChat filled a
 * different field. A user the cache has no image for at all still gets ''.
 */
export function profilePictureUrl(user: any): string {
    return (
        user.profilePicOverride ||
        user.currentAvatarImageUrl ||
        user.userIcon ||
        user.imageUrl ||
        user.iconUrl ||
        user.thumbnailUrl ||
        user.profilePicOverrideThumbnail ||
        user.currentAvatarThumbnailImageUrl ||
        ''
    );
}

export function avatarThumbnailUrl(user: any): string {
    return (
        user.currentAvatarThumbnailImageUrl ||
        user.profilePicOverrideThumbnail ||
        user.thumbnailUrl ||
        user.imageUrl ||
        ''
    );
}

function intParam(raw: string | null, fallback: number, max: number): number {
    const parsed = Number.parseInt(raw ?? '', 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return fallback;
    }
    return Math.min(parsed, max);
}

const MAX_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @returns The local user's id, '' if unknown
 */
async function resolveSelfId(
    handle: import('./db/database.ts').DatabaseHandle,
    getCurrentUser: () => any
): Promise<string> {
    return getCurrentUser()?.id || (await handle.configRepository.getString('lastUserLoggedIn', ''));
}

/**
 * Intervals during which the local user and another player were in the same
 * instance, derived from the game log:
 *
 * - The local user's stays are `gamelog_location` rows (`created_at` = join, `time` = ms stayed, written on leaving);
 * - Another player's presence ends at an `OnPlayerLeft` row's `created_at` and began `time` ms earlier. The
 *   together-interval is the intersection of the two within one location. `otherPlayerCount` is the number of _other_
 *   distinct players (neither the local user nor the subject) present at any point during that interval, so 0 means a
 *   1-on-1. Stays still in progress have no duration yet and are omitted. Only stays starting inside the window are
 *   considered.
 *
 * @returns Newest
 * first
 */
async function computeTogether(
    handle: import('./db/database.ts').DatabaseHandle,
    selfId: string,
    {
        userId,
        userIds,
        days,
        maxOthers
    }: { userId?: string; userIds?: Set<string>; days: number; maxOthers: number | null }
): Promise<{ userId: string; start: string; end: string; durationMs: number; otherPlayerCount: number }[]> {
    const since = new Date(Date.now() - days * DAY_MS).toISOString();
    const stays = await handle.sql.Execute(
        `SELECT created_at, location, time FROM gamelog_location
         WHERE created_at >= @since AND time > 0 AND location != ''`,
        { '@since': since }
    );
    const leaves = await handle.sql.Execute(
        `SELECT user_id, location, created_at, time FROM gamelog_join_leave
         WHERE type = 'OnPlayerLeft' AND user_id != '' AND time > 0
           AND created_at >= @since`,
        { '@since': since }
    );
    const byLocation: Map<string, { userId: string; start: number; end: number }[]> = new Map();
    for (const [uid, location, createdAt, time] of leaves) {
        if (uid === selfId) {
            continue;
        }
        const end = Date.parse(createdAt);
        if (Number.isNaN(end)) {
            continue;
        }
        const list = byLocation.get(location) ?? [];
        list.push({ userId: uid, start: end - time, end });
        byLocation.set(location, list);
    }
    const results = [];
    for (const [createdAt, location, time] of stays) {
        const stayStart = Date.parse(createdAt);
        const stayEnd = stayStart + time;
        const present = byLocation.get(location);
        if (!present || Number.isNaN(stayStart)) {
            continue;
        }
        for (const subject of present) {
            if (userId && subject.userId !== userId) {
                continue;
            }
            if (userIds && !userIds.has(subject.userId)) {
                continue;
            }
            const start = Math.max(stayStart, subject.start);
            const end = Math.min(stayEnd, subject.end);
            if (end <= start) {
                continue;
            }
            const others = new Set();
            for (const other of present) {
                if (other.userId !== subject.userId && other.start < end && other.end > start) {
                    others.add(other.userId);
                }
            }
            if (maxOthers !== null && others.size > maxOthers) {
                continue;
            }
            results.push({
                userId: subject.userId,
                start: new Date(start).toISOString(),
                end: new Date(end).toISOString(),
                durationMs: end - start,
                otherPlayerCount: others.size
            });
        }
    }
    return results.toSorted((x, y) => y.start.localeCompare(x.start));
}

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });

const nullable = (type: string, extra: Record<string, any> = {}) => ({ type: [type, 'null'], ...extra });
const nullableRef = (name: string) => ({ oneOf: [ref(name), { type: 'null' }] });
const object = (properties: Record<string, any>) => ({
    type: 'object',
    required: Object.keys(properties),
    properties
});

export const schemas: Record<string, Record<string, any>> = {
    Presence: object({
        version: { type: 'integer', enum: [1] },
        state: { type: 'string', enum: ['in_world', 'offline'] },
        since: nullable('string', { format: 'date-time', description: 'When the server saw the account arrive' }),
        user: nullableRef('PresenceUser'),
        world: nullableRef('PresenceWorld'),
        instance: nullableRef('PresenceInstance')
    }),
    PresenceUser: object({
        id: { type: 'string', example: 'usr_00000000-0000-0000-0000-000000000000' },
        displayName: { type: 'string' },
        status: { type: 'string', description: '`join me`, `active`, `ask me` or `busy`' },
        statusDescription: { type: 'string', description: 'The custom status text' },
        profilePictureUrl: nullable('string'),
        avatarId: nullable('string'),
        avatarName: nullable('string', { description: 'Null until VRChat has answered, and where it will not say' }),
        avatarImageUrl: nullable('string'),
        avatarThumbnailUrl: nullable('string')
    }),
    PresenceWorld: object({
        id: { type: 'string', example: 'wrld_00000000-0000-0000-0000-000000000000' },
        name: nullable('string', { description: 'Null, like every field below, until VRChat has answered' }),
        author: nullable('string'),
        description: nullable('string'),
        imageUrl: nullable('string'),
        thumbnailUrl: nullable('string'),
        capacity: nullable('integer'),
        recommendedCapacity: nullable('integer'),
        releaseStatus: nullable('string')
    }),
    PresenceInstance: object({
        id: { type: 'string', example: '12345' },
        location: { type: 'string' },
        type: {
            type: 'string',
            enum: ['public', 'invite', 'invite+', 'friends', 'friends+', 'group', 'groupPublic', 'groupPlus']
        },
        groupId: nullable('string'),
        region: nullable('string'),
        playerCount: nullable('integer', { description: 'The account included' }),
        playerCountSource: {
            type: ['string', 'null'],
            enum: ['game', 'api', null],
            description: '`game`: live, from the game log of an open desktop session. `api`: asked once on arrival.'
        }
    }),
    Error: {
        type: 'object',
        required: ['ok', 'error'],
        properties: {
            ok: { type: 'boolean', enum: [false] },
            error: { type: 'string' }
        }
    },
    CurrentUser: {
        type: 'object',
        required: ['id', 'displayName', 'profilePictureUrl', 'avatarThumbnailUrl', 'discordId'],
        properties: {
            id: { type: 'string', example: 'usr_00000000-0000-0000-0000-000000000000' },
            displayName: { type: 'string' },
            profilePictureUrl: {
                type: 'string',
                description: 'Profile picture override, else current avatar image, else user icon. Empty if none.'
            },
            avatarThumbnailUrl: { type: 'string' },
            discordId: {
                type: ['string', 'null'],
                description: 'Discord user id, if VRChat has ever shown one for this user (persisted; null otherwise)'
            }
        }
    },
    TogetherInterval: {
        type: 'object',
        required: ['userId', 'start', 'end', 'durationMs', 'otherPlayerCount'],
        properties: {
            userId: {
                type: 'string',
                description: 'The other player. Look up details with /api/v1/users.'
            },
            start: { type: 'string', format: 'date-time' },
            end: { type: 'string', format: 'date-time' },
            durationMs: { type: 'integer', minimum: 1 },
            otherPlayerCount: {
                type: 'integer',
                minimum: 0,
                description:
                    'Distinct other players (not you, not userId) present at any point during the interval. 0 = 1-on-1.'
            }
        }
    },
    Friend: {
        type: 'object',
        required: ['id', 'displayName', 'state', 'status', 'profilePictureUrl', 'avatarThumbnailUrl', 'discordId'],
        properties: {
            id: { type: 'string' },
            displayName: { type: 'string' },
            state: { type: 'string', enum: FRIEND_STATES },
            status: {
                type: 'string',
                description: "The friend's status (`join me`, `active`, `ask me`, `busy`, …). Empty if not cached."
            },
            profilePictureUrl: { type: 'string', description: 'Empty if the user is not cached' },
            avatarThumbnailUrl: { type: 'string', description: 'Empty if the user is not cached' },
            note: {
                type: ['string', 'null'],
                description:
                    'Your private VRChat note on this user (null if none). Present only for keys with the notes:read scope.'
            },
            discordId: {
                type: ['string', 'null'],
                description: 'Discord user id, if VRChat has ever shown one for this user (persisted; null otherwise)'
            }
        }
    },
    CachedUser: {
        type: 'object',
        required: ['id', 'displayName', 'profilePictureUrl', 'avatarThumbnailUrl', 'discordId'],
        properties: {
            id: { type: 'string' },
            displayName: { type: 'string' },
            profilePictureUrl: { type: 'string' },
            avatarThumbnailUrl: { type: 'string' },
            note: {
                type: ['string', 'null'],
                description:
                    'Your private VRChat note on this user (null if none). Present only for keys with the notes:read scope.'
            },
            discordId: {
                type: ['string', 'null'],
                description: 'Discord user id, if VRChat has ever shown one for this user (persisted; null otherwise)'
            }
        }
    }
};

const errorResponses = (...codes) =>
    Object.fromEntries(
        codes.map((code) => [
            String(code),
            {
                description: {
                    401: 'Missing, invalid or expired API key',
                    403: 'Key lacks the required scope',
                    404: 'Not found (or user not in the cache)',
                    503: 'The server is not logged in to VRChat right now'
                }[code],
                content: { 'application/json': { schema: ref('Error') } }
            }
        ])
    );

const okEnvelope = (key, schema) => ({
    type: 'object',
    required: ['ok', key],
    properties: { ok: { type: 'boolean', enum: [true] }, [key]: schema }
});

export type RouteContext = {
    handle: import('./db/database.ts').DatabaseHandle;
    getCurrentUser: () => any;
    getCachedUser: (id: string) => any;
    resolveUser: (id: string) => Promise<any>;
    noteFor: (id: string) => { note?: string | null };
    getFriends: () => any[];
    url: URL;
    params: Record<string, string>;
    body?: any;
    /** Null until the server's stores have loaded */
    presence: PresenceFeed | null;
};
export type Route = {
    method?: 'GET' | 'POST' | 'PUT';
    path: string;
    requestBody?: Record<string, any>;
    scope: string;
    operationId: string;
    summary: string;
    description?: string;
    parameters?: Record<string, any>[];
    responses: Record<string, Record<string, any>>;
    handler: (ctx: RouteContext) => RouteResult | Promise<RouteResult>;
};
/** A JSON answer, or with `stream` the presence feed as server-sent events */
export type RouteResult = { status: number; body?: any; stream?: PresenceFeed };

const MAX_IDS = 50;

/** A JSON body's number, read with the same bounds as a query parameter. */
function numberParam(value: unknown, fallback: number, max: number) {
    return intParam(typeof value === 'number' ? String(value) : null, fallback, max);
}

/** @param friend A friend store context */
function publicFriend(friend: any) {
    const user = friend.ref;
    return {
        id: friend.id,
        displayName: user?.displayName || friend.name || '',
        state: friend.state || 'offline',
        status: user?.status || '',
        profilePictureUrl: user ? profilePictureUrl(user) : '',
        avatarThumbnailUrl: user ? avatarThumbnailUrl(user) : '',
        discordId: getDiscordId(friend.id) ?? user?.discordId ?? null
    };
}
const USER_ID_PATTERN = '^usr_[0-9a-f-]+$';
const USER_ID_RE = new RegExp(USER_ID_PATTERN);

/**
 * @param ids A request body's `ids`
 * @returns The distinct ids, or `null` if it isn't an array of 1-{@link MAX_IDS} user ids
 */
function parseUserIdList(ids: any): string[] | null {
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && USER_ID_RE.test(id))) {
        return null;
    }
    const distinct = [...new Set(ids)];
    return distinct.length >= 1 && distinct.length <= MAX_IDS ? distinct : null;
}

function publicUser(user: any) {
    return {
        id: user.id,
        displayName: user.displayName,
        profilePictureUrl: profilePictureUrl(user),
        avatarThumbnailUrl: avatarThumbnailUrl(user),
        discordId: getDiscordId(user.id) ?? user.discordId ?? null
    };
}

function lookupUsers(
    rawIds: string[],
    getCachedUser: (id: string) => any,
    noteFor: (id: string) => { note?: string | null }
): { status: number; body: any } {
    const ids = [...new Set(rawIds)];
    if (ids.length === 0 || ids.length > MAX_IDS) {
        return { status: 400, body: { ok: false, error: `ids must list 1-${MAX_IDS} user ids` } };
    }
    const users = {};
    const missing = [];
    for (const id of ids) {
        const user = getCachedUser(id);
        if (user) {
            users[id] = { ...publicUser(user), ...noteFor(id) };
        } else {
            missing.push(id);
        }
    }
    return { status: 200, body: { ok: true, users, missing } };
}

const usersResponses = {
    200: {
        description: 'Cached users keyed by id',
        content: {
            'application/json': {
                schema: {
                    type: 'object',
                    required: ['ok', 'users', 'missing'],
                    properties: {
                        ok: { type: 'boolean', enum: [true] },
                        users: { type: 'object', additionalProperties: ref('CachedUser') },
                        missing: { type: 'array', items: { type: 'string' } }
                    }
                }
            }
        }
    },
    400: { description: 'Missing ids or too many', content: { 'application/json': { schema: ref('Error') } } },
    ...errorResponses(401, 403)
};

const togetherResponses = {
    200: {
        description: 'Intervals, newest first',
        content: {
            'application/json': {
                schema: {
                    type: 'object',
                    required: ['ok', 'since', 'total', 'results'],
                    properties: {
                        ok: { type: 'boolean', enum: [true] },
                        since: { type: 'string', format: 'date-time', description: 'Start of the window used' },
                        total: { type: 'integer', description: 'Matching intervals before pagination' },
                        results: { type: 'array', items: ref('TogetherInterval') }
                    }
                }
            }
        }
    },
    ...errorResponses(401, 403)
};

/** @param fromPath Whether userId comes from the path */
function togetherHandler(fromPath: boolean) {
    return async ({ handle, getCurrentUser, url, params }) => {
        const days = Math.max(1, intParam(url.searchParams.get('days'), MAX_DAYS, MAX_DAYS));
        const maxRaw = url.searchParams.get('maxOthers');
        const all = await computeTogether(handle, await resolveSelfId(handle, getCurrentUser), {
            userId: fromPath ? params.userId : undefined,
            days,
            maxOthers: maxRaw === null ? null : intParam(maxRaw, 0, 1e6)
        });
        const limit = Math.max(1, intParam(url.searchParams.get('limit'), DEFAULT_LIMIT, MAX_LIMIT));
        const offset = intParam(url.searchParams.get('offset'), 0, 1e9);
        return {
            status: 200,
            body: {
                ok: true,
                since: new Date(Date.now() - days * DAY_MS).toISOString(),
                total: all.length,
                results: all.slice(offset, offset + limit)
            }
        };
    };
}

/** @returns The change a request body asks for, or null if it asks for none or for something else */
function statusChange(body: unknown): StatusChange | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return null;
    }
    const entries = Object.entries(body);
    const valid = entries.every(([field, value]) =>
        field === 'status'
            ? (STATUSES as readonly unknown[]).includes(value)
            : field === 'statusDescription' && typeof value === 'string' && value.length <= STATUS_DESCRIPTION_MAX
    );
    return entries.length > 0 && valid ? body : null;
}

const PRESENCE_STARTING = { status: 503, body: { ok: false, error: 'The server is still starting' } };

export const routes: Route[] = [
    {
        path: '/api/v1/presence',
        scope: 'presence:read',
        operationId: 'getPresence',
        summary: 'Where you are now',
        description:
            'The world and instance the account is in (private instances included), how many players are there, and its avatar and status. `state` is `offline` outside a world and while the server is not logged in. See `docs/external-api.md`.',
        responses: {
            200: {
                description: 'The current presence',
                content: { 'application/json': { schema: okEnvelope('presence', ref('Presence')) } }
            },
            ...errorResponses(401, 403, 503)
        },
        handler({ presence }) {
            return presence ? { status: 200, body: { ok: true, presence: presence.current() } } : PRESENCE_STARTING;
        }
    },
    {
        path: '/api/v1/presence/stream',
        scope: 'presence:read',
        operationId: 'streamPresence',
        summary: 'Where you are, as it changes',
        description:
            'Server-sent events: each `data:` line is a whole `Presence` object, the current one first, then one per change. Comment lines keep the connection alive. Ends when the key is revoked or expires, and when the server stops.',
        responses: {
            200: {
                description: 'The event stream',
                content: { 'text/event-stream': { schema: ref('Presence') } }
            },
            ...errorResponses(401, 403, 503)
        },
        handler({ presence }) {
            return presence ? { status: 200, stream: presence } : PRESENCE_STARTING;
        }
    },
    {
        method: 'PUT',
        path: '/api/v1/presence/status',
        scope: 'status:write',
        operationId: 'setStatus',
        summary: 'Change your status',
        description:
            'Changes the account’s status, custom status text, or both, at VRChat. Send at least one. A change to what is already set is not passed on, and at most 10 changes a minute are.',
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        additionalProperties: false,
                        minProperties: 1,
                        properties: {
                            status: { type: 'string', enum: [...STATUSES] },
                            statusDescription: { type: 'string', maxLength: STATUS_DESCRIPTION_MAX }
                        }
                    }
                }
            }
        },
        responses: {
            200: {
                description: 'The status is as asked',
                content: { 'application/json': { schema: okEnvelope('changed', { type: 'boolean' }) } }
            },
            ...errorResponses(400, 401, 403, 409, 429, 502, 503)
        },
        async handler({ presence, body }) {
            const change = statusChange(body);
            if (!change) {
                return {
                    status: 400,
                    body: {
                        ok: false,
                        error: `Send status (${STATUSES.join(', ')}), statusDescription (at most ${STATUS_DESCRIPTION_MAX} characters), or both`
                    }
                };
            }
            if (!presence) {
                return PRESENCE_STARTING;
            }
            let outcome: string;
            try {
                outcome = await presence.setStatus(change);
            } catch (err) {
                log.warn('Public API: VRChat refused a status change', { message: err?.message });
                return { status: 502, body: { ok: false, error: 'VRChat did not accept the change' } };
            }
            if (outcome === 'signed_out') {
                return { status: 409, body: { ok: false, error: 'The server is not signed in to VRChat' } };
            }
            if (outcome === 'limited') {
                return { status: 429, body: { ok: false, error: 'Too many status changes; try again in a minute' } };
            }
            return { status: 200, body: { ok: true, changed: outcome === 'saved' } };
        }
    },
    {
        path: '/api/v1/me',
        scope: 'profile:read',
        operationId: 'getMe',
        summary: 'Current user',
        description: 'The VRChat account the server is logged in as: name and profile picture.',
        responses: {
            200: {
                description: 'The current user',
                content: {
                    'application/json': { schema: okEnvelope('user', ref('CurrentUser')) }
                }
            },
            ...errorResponses(401, 403, 503)
        },
        handler({ getCurrentUser }) {
            const user = getCurrentUser();
            if (!user?.id) {
                return {
                    status: 503,
                    body: {
                        ok: false,
                        error: 'The server is not logged in to VRChat right now'
                    }
                };
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    user: {
                        id: user.id,
                        displayName: user.displayName,
                        profilePictureUrl: profilePictureUrl(user),
                        avatarThumbnailUrl: avatarThumbnailUrl(user),
                        discordId: getDiscordId(user.id) ?? user.discordId ?? null
                    }
                }
            };
        }
    },
    {
        path: '/api/v1/time-together',
        scope: 'playtime:read',
        operationId: 'listTimeTogether',
        summary: 'When you were in the same instance as other players',
        description:
            'One entry per shared-instance interval (start, end, duration, number of other players present), newest first, for calendar mapping. Entries carry only user ids; resolve names with /api/v1/users. Limited to the last 90 days and paginated.',
        parameters: [
            {
                name: 'days',
                in: 'query',
                description: `Look-back window in days; stays starting earlier are excluded. Capped at ${MAX_DAYS}.`,
                schema: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: MAX_DAYS }
            },
            {
                name: 'maxOthers',
                in: 'query',
                description: 'Only intervals with at most this many other players. 0 = 1-on-1 only.',
                schema: { type: 'integer', minimum: 0 }
            },
            {
                name: 'limit',
                in: 'query',
                schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }
            },
            {
                name: 'offset',
                in: 'query',
                schema: { type: 'integer', minimum: 0, default: 0 }
            }
        ],
        responses: togetherResponses,
        handler: togetherHandler(false)
    },
    {
        method: 'POST',
        path: '/api/v1/time-together',
        scope: 'playtime:read',
        operationId: 'postTimeTogether',
        summary: 'When you were in the same instance as several users (ids in the body)',
        description: `Same data as GET /api/v1/time-together/{userId}, for up to ${MAX_IDS} users in one request, grouped by user id (every requested id is present, with \`total: 0\` if you have not met). \`limit\` and \`offset\` apply to each user's list separately. Read-only: nothing is created or changed.`,
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['ids'],
                        properties: {
                            ids: {
                                type: 'array',
                                minItems: 1,
                                maxItems: MAX_IDS,
                                items: { type: 'string', pattern: USER_ID_PATTERN }
                            },
                            days: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: MAX_DAYS },
                            maxOthers: {
                                type: 'integer',
                                minimum: 0,
                                description: 'Only intervals with at most this many other players. 0 = 1-on-1 only.'
                            },
                            limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT },
                            offset: { type: 'integer', minimum: 0, default: 0 }
                        }
                    }
                }
            }
        },
        responses: {
            200: {
                description: 'Intervals per user, newest first',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            required: ['ok', 'since', 'users'],
                            properties: {
                                ok: { type: 'boolean', enum: [true] },
                                since: { type: 'string', format: 'date-time', description: 'Start of the window used' },
                                users: {
                                    type: 'object',
                                    additionalProperties: {
                                        type: 'object',
                                        required: ['total', 'results'],
                                        properties: {
                                            total: {
                                                type: 'integer',
                                                description: 'Matching intervals before pagination'
                                            },
                                            results: { type: 'array', items: ref('TogetherInterval') }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            400: {
                description: 'Missing, malformed or too many ids',
                content: { 'application/json': { schema: ref('Error') } }
            },
            ...errorResponses(401, 403)
        },
        async handler({ handle, getCurrentUser, body }) {
            const ids = parseUserIdList(body?.ids);
            if (!ids) {
                return {
                    status: 400,
                    body: { ok: false, error: `body must include "ids": [1-${MAX_IDS} distinct "usr_…" ids]` }
                };
            }
            const days = Math.max(1, numberParam(body.days, MAX_DAYS, MAX_DAYS));
            const maxOthers = typeof body.maxOthers === 'number' ? numberParam(body.maxOthers, 0, 1e6) : null;
            const limit = Math.max(1, numberParam(body.limit, DEFAULT_LIMIT, MAX_LIMIT));
            const offset = numberParam(body.offset, 0, 1e9);
            const all = await computeTogether(handle, await resolveSelfId(handle, getCurrentUser), {
                userIds: new Set(ids),
                days,
                maxOthers
            });
            const byUser = Object.fromEntries(ids.map((id) => [id, []]));
            for (const interval of all) {
                byUser[interval.userId].push(interval);
            }
            return {
                status: 200,
                body: {
                    ok: true,
                    since: new Date(Date.now() - days * DAY_MS).toISOString(),
                    users: Object.fromEntries(
                        Object.entries(byUser).map(([id, list]) => [
                            id,
                            { total: list.length, results: list.slice(offset, offset + limit) }
                        ])
                    )
                }
            };
        }
    },
    {
        path: '/api/v1/time-together/{userId}',
        scope: 'playtime:read',
        operationId: 'getTimeTogether',
        summary: 'When you were in the same instance as one user',
        description: 'Same as the list, for a single user. Empty `results` if you have not met.',
        parameters: [
            {
                name: 'userId',
                in: 'path',
                required: true,
                schema: { type: 'string', pattern: '^usr_[0-9a-f-]+$' }
            },
            {
                name: 'days',
                in: 'query',
                description: `Look-back window in days; stays starting earlier are excluded. Capped at ${MAX_DAYS}.`,
                schema: { type: 'integer', minimum: 1, maximum: MAX_DAYS, default: MAX_DAYS }
            },
            {
                name: 'maxOthers',
                in: 'query',
                description: 'Only intervals with at most this many other players. 0 = 1-on-1 only.',
                schema: { type: 'integer', minimum: 0 }
            },
            {
                name: 'limit',
                in: 'query',
                schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }
            },
            {
                name: 'offset',
                in: 'query',
                schema: { type: 'integer', minimum: 0, default: 0 }
            }
        ],
        responses: togetherResponses,
        handler: togetherHandler(true)
    },
    {
        path: '/api/v1/users',
        scope: 'users:read',
        operationId: 'getUsers',
        summary: 'Cached details for several users',
        description: `Name and picture for up to ${MAX_IDS} user ids, from the server's cache only (VRChat is never queried). Ids not cached are listed in \`missing\`.`,
        parameters: [
            {
                name: 'ids',
                in: 'query',
                required: true,
                description: 'Comma-separated user ids',
                schema: { type: 'string' }
            }
        ],
        responses: usersResponses,
        handler({ getCachedUser, noteFor, url }) {
            return lookupUsers((url.searchParams.get('ids') ?? '').split(',').filter(Boolean), getCachedUser, noteFor);
        }
    },
    {
        method: 'POST',
        path: '/api/v1/users',
        scope: 'users:read',
        operationId: 'postUsers',
        summary: 'Cached details for several users (ids in the body)',
        description: `Same as GET /api/v1/users, with the ids in a JSON body instead of the query string, so long lists don't hit URL length limits. Up to ${MAX_IDS} ids; VRChat is never queried. Ids not cached are listed in \`missing\`. Read-only: nothing is created or changed.`,
        requestBody: {
            required: true,
            content: {
                'application/json': {
                    schema: {
                        type: 'object',
                        required: ['ids'],
                        properties: {
                            ids: {
                                type: 'array',
                                minItems: 1,
                                maxItems: MAX_IDS,
                                items: { type: 'string', pattern: USER_ID_PATTERN }
                            }
                        }
                    }
                }
            }
        },
        responses: usersResponses,
        handler({ getCachedUser, noteFor, body }) {
            const ids = parseUserIdList(body?.ids);
            if (!ids) {
                return {
                    status: 400,
                    body: { ok: false, error: `body must be { "ids": [1-${MAX_IDS} distinct "usr_…" ids] }` }
                };
            }
            return lookupUsers(ids, getCachedUser, noteFor);
        }
    },
    {
        path: '/api/v1/friends',
        scope: 'friends:read',
        operationId: 'listFriends',
        summary: 'Your friend list',
        description:
            "The account's friends from the server's cache (VRChat is never queried): name, picture, status and online state, sorted by name. Locations, status text and everything else are deliberately not exposed. `503` while the server is not logged in to VRChat.",
        parameters: [
            {
                name: 'state',
                in: 'query',
                description: 'Comma-separated states to include, e.g. `online,active`. Default: all.',
                schema: { type: 'string', example: 'online,active' }
            },
            {
                name: 'limit',
                in: 'query',
                schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }
            },
            {
                name: 'offset',
                in: 'query',
                schema: { type: 'integer', minimum: 0, default: 0 }
            }
        ],
        responses: {
            200: {
                description: 'Friends sorted by name',
                content: {
                    'application/json': {
                        schema: {
                            type: 'object',
                            required: ['ok', 'total', 'results'],
                            properties: {
                                ok: { type: 'boolean', enum: [true] },
                                total: { type: 'integer', description: 'Matching friends before pagination' },
                                results: { type: 'array', items: ref('Friend') }
                            }
                        }
                    }
                }
            },
            400: { description: 'Unknown state', content: { 'application/json': { schema: ref('Error') } } },
            ...errorResponses(401, 403, 503)
        },
        handler({ getCurrentUser, getFriends, noteFor, url }) {
            if (!getCurrentUser()?.id) {
                return {
                    status: 503,
                    body: { ok: false, error: 'The server is not logged in to VRChat right now' }
                };
            }
            const stateParam = url.searchParams.get('state');
            const states = stateParam === null ? null : stateParam.split(',').filter(Boolean);
            if (states && (states.length === 0 || !states.every((state) => FRIEND_STATES.includes(state)))) {
                return {
                    status: 400,
                    body: { ok: false, error: `state must be a comma-separated list of ${FRIEND_STATES.join(', ')}` }
                };
            }
            const friends = getFriends()
                .map((friend) => Object.assign(publicFriend(friend), noteFor(friend.id)))
                .filter((friend) => !states || states.includes(friend.state))
                .toSorted(
                    (x, y) =>
                        x.displayName.localeCompare(y.displayName, undefined, { sensitivity: 'base' }) ||
                        x.id.localeCompare(y.id)
                );
            const limit = Math.max(1, intParam(url.searchParams.get('limit'), DEFAULT_LIMIT, MAX_LIMIT));
            const offset = intParam(url.searchParams.get('offset'), 0, 1e9);
            return {
                status: 200,
                body: { ok: true, total: friends.length, results: friends.slice(offset, offset + limit) }
            };
        }
    },
    {
        path: '/api/v1/users/{userId}',
        scope: 'users:read',
        operationId: 'getUser',
        summary: 'Details for one user',
        description:
            'Served from the in-memory cache, else the persistent local cache (fresh for 24 h), else fetched from VRChat and stored. Bulk routes never query VRChat. `404` if no source has the user.',
        parameters: [
            {
                name: 'userId',
                in: 'path',
                required: true,
                schema: { type: 'string', pattern: '^usr_[0-9a-f-]+$' }
            }
        ],
        responses: {
            200: {
                description: 'The cached user',
                content: { 'application/json': { schema: okEnvelope('user', ref('CachedUser')) } }
            },
            ...errorResponses(401, 403, 404)
        },
        async handler({ resolveUser, noteFor, params }) {
            const user = await resolveUser(params.userId);
            if (!user) {
                return { status: 404, body: { ok: false, error: 'User is not in the cache' } };
            }
            return { status: 200, body: { ok: true, user: { ...publicUser(user), ...noteFor(params.userId) } } };
        }
    }
];

/**
 * @returns Matcher with one named group per `{param}`
 */
function pathMatcher(route: Route): RegExp {
    const source = route.path
        .split('/')
        .map((segment) => {
            const param = /^\{(\w+)\}$/.exec(segment);
            const declared = param ? route.parameters?.find((p) => p.in === 'path' && p.name === param[1]) : null;
            return param
                ? `(?<${param[1]}>${(declared?.schema?.pattern ?? '^[^/]+$').replace(/^\^|\$$/g, '')})`
                : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/');
    return new RegExp(`^${source}$`);
}

const matchers = new Map(routes.map((route) => [route, pathMatcher(route)]));

/**
 * @param [method] Matches only routes with this method; omit to match any
 */
export function matchRoute(pathname: string, method?: string): { route: Route; params: Record<string, string> } | null {
    for (const route of routes) {
        if (method && (route.method ?? 'GET') !== method) {
            continue;
        }
        const match = matchers.get(route).exec(pathname);
        if (match) {
            return { route, params: { ...match.groups } };
        }
    }
    return null;
}

/**
 * @returns Methods some route accepts at this path (empty = no such path)
 */
export function allowedMethods(pathname: string): string[] {
    return routes.filter((route) => matchers.get(route).test(pathname)).map((route) => route.method ?? 'GET');
}

/**
 * @param scopes The registry from `./api-keys.ts`
 * @returns An OpenAPI 3.1 document
 */
export function buildOpenApiSpec(scopes: Record<string, string>): Record<string, any> {
    const paths = {};
    for (const route of routes) {
        paths[route.path] ??= {};
        paths[route.path][(route.method ?? 'GET').toLowerCase()] = {
            operationId: route.operationId,
            summary: route.summary,
            ...(route.description ? { description: route.description } : {}),
            tags: [route.scope.split(':')[0]],
            security: [{ apiKey: [] }],
            'x-required-scope': route.scope,
            ...(route.parameters ? { parameters: route.parameters } : {}),
            ...(route.requestBody ? { requestBody: route.requestBody } : {}),
            responses: route.responses
        };
    }
    return {
        openapi: '3.1.0',
        info: {
            title: 'VRCX-Headless external API',
            version: '1',
            description:
                "API-key-authenticated access to the headless server's local cache (POST is used only to send long id lists in a body). Read-only except for the routes of the `status:write` scope. Opt-in via VRCX_API_ENABLED. Scopes: " +
                Object.entries(scopes)
                    .map(([name, what]) => `\`${name}\` (${what})`)
                    .join('; ') +
                '.'
        },
        paths,
        components: {
            securitySchemes: {
                apiKey: {
                    type: 'http',
                    scheme: 'bearer',
                    description: 'A key from POST /api/keys: `Authorization: Bearer vrcx_<id>_<secret>`'
                }
            },
            schemas
        }
    };
}
