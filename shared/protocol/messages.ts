/**
 * The messages of the sync channel, `/api/sync`: what the server sends a
 * client, and the query a client connects with. The server validates what it
 * receives; a client validates in development builds and trusts its own
 * server in production.
 *
 * `ServerMessage` is a plain union because `notice` has two shapes; a parser
 * can still branch on `t` first.
 */
import { z } from 'zod/v4';

const seq = z.number().int().positive();
/** As the server's `normalizeClientId` accepts a client id. */
const clientId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
/** The server's MAJOR.MINOR, such as `20260718.1`. */
const majorMinor = z.string().regex(/^\d{8}\.\d+$/);

/** The query of `GET /api/sync`. Query values arrive as strings. */
export const ConnectQuery = z.object({
    protocol: z.coerce.number().int().positive(),
    client: clientId,
    epoch: z.string().max(64).optional(),
    after: z.coerce.number().int().nonnegative().optional()
});

export const Hello = z.object({
    t: z.literal('hello'),
    // Any number, not just PROTOCOL: a client handles a mismatch rather than failing to parse it.
    protocol: z.number().int().positive(),
    serverVersion: majorMinor,
    epoch: z.string(),
    seq: z.number().int().nonnegative(),
    resumed: z.boolean(),
    server: z.string()
});

/** A VRChat pipeline frame, relayed as it arrived. */
export const VrcFrame = z.object({ t: z.literal('vrc'), seq, raw: z.string() });

/** Objects the server fetched or a client reported; favourites are not observed as objects. */
export const Observed = z.object({
    t: z.literal('observed'),
    seq,
    kind: z.enum([
        'user',
        'currentUser',
        'publicProfile',
        'group',
        'groupList',
        'notification',
        'hiddenFriendRequest',
        'notificationV2',
        'groupInstances'
    ]),
    items: z.array(z.unknown()),
    by: clientId.nullable(),
    // True when the server's own catch-up produced it; applied with alerts muted.
    catchUp: z.boolean().optional()
});

export const RowSet = z.enum([
    'feed.gps',
    'feed.status',
    'feed.bio',
    'feed.avatar',
    'feed.onlineOffline',
    'gamelog.location',
    'gamelog.joinLeave',
    'gamelog.portalSpawn',
    'gamelog.videoPlay',
    'gamelog.resourceLoad',
    'gamelog.event',
    'gamelog.external'
]);

export const Row = z.object({
    t: z.literal('row'),
    seq,
    set: RowSet,
    rows: z.array(z.record(z.string(), z.unknown())).min(1)
});

/** A table changed in a way rows cannot carry; the client reloads it. */
export const Changed = z.object({
    t: z.literal('changed'),
    seq,
    set: z.enum(['friendLog', 'gamelog', 'tempAutoAccept']),
    // Null when merged from more than one client.
    by: clientId.nullable()
});

export const Notification = z.object({ t: z.literal('notification'), seq, json: z.unknown() });

/** What the server did on the user's behalf. */
export const Notice = z.discriminatedUnion('kind', [
    z.object({
        t: z.literal('notice'),
        seq,
        // Auto invite, auto decline, Auto Change Status, old-print clean-up.
        kind: z.literal('toast'),
        level: z.enum(['info', 'success', 'warning', 'error']),
        text: z.string().max(500)
    }),
    z.object({
        t: z.literal('notice'),
        seq,
        kind: z.enum(['inventoryBundles', 'freeStoreItems']),
        // Merged by id.
        items: z
            .array(z.object({ id: z.string() }).passthrough())
            .min(1)
            .max(500)
    })
]);

export const Config = z.object({
    t: z.literal('config'),
    seq,
    key: z.string().max(256),
    // Absent when removed, over 64 KiB, or savedCredentials.
    value: z.unknown().optional(),
    removed: z.boolean(),
    // The key's version after the write; 0 until settings are versioned, meaning applied in seq order.
    version: z.number().int().nonnegative(),
    by: clientId.nullable()
});

export const Heartbeat = z.object({ t: z.literal('hb'), seq: z.number().int().nonnegative() });

/**
 * Past this size a config value is left out of a `config` message and of the
 * settings snapshot, and a client reads the key over RPC when it needs it.
 */
export const MAX_INLINE_VALUE_BYTES = 64 * 1024;

/** The longest key the settings snapshot carries; the server leaves out a longer one. */
export const MAX_SNAPSHOT_KEY_LENGTH = 256;

/** 0 for a key never versioned. */
const snapshotVersion = z.number().int().nonnegative();

/**
 * Every setting a client may read, with its version: the reply to one RPC,
 * not a stream message. Keys are lowercased, as `services/config.js` stores
 * them, without its `config:` prefix; server-only keys are absent.
 */
export const ConfigSnapshot = z.object({
    keys: z.record(
        z.string().max(MAX_SNAPSHOT_KEY_LENGTH),
        z.union([
            // A key removed since it was written. First: the entry below would parse it too, dropping `removed`.
            z.object({ removed: z.literal(true), version: snapshotVersion }),
            z.object({
                // The stored string; absent over 64 KiB, fetched by RPC when read.
                value: z.string().optional(),
                version: snapshotVersion
            })
        ])
    )
});

export const ServerMessage = z.union([
    Hello,
    VrcFrame,
    Observed,
    Row,
    Changed,
    Notification,
    Notice,
    Config,
    Heartbeat
]);

/** The reason of a protocol close (code 4002), as JSON within WebSocket's 123-byte limit. */
export const ProtocolCloseReason = z.object({
    client: z.enum(['newer', 'older']),
    serverVersion: majorMinor
});

export type ConnectQueryType = z.infer<typeof ConnectQuery>;
export type HelloType = z.infer<typeof Hello>;
export type VrcFrameType = z.infer<typeof VrcFrame>;
export type ObservedType = z.infer<typeof Observed>;
export type RowSetType = z.infer<typeof RowSet>;
export type RowType = z.infer<typeof Row>;
export type ChangedType = z.infer<typeof Changed>;
export type NotificationType = z.infer<typeof Notification>;
export type NoticeType = z.infer<typeof Notice>;
export type ConfigType = z.infer<typeof Config>;
export type HeartbeatType = z.infer<typeof Heartbeat>;
export type ConfigSnapshotType = z.infer<typeof ConfigSnapshot>;
export type ServerMessageType = z.infer<typeof ServerMessage>;
export type ProtocolCloseReasonType = z.infer<typeof ProtocolCloseReason>;
