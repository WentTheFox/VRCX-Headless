# Appendix B. Message schemas

Part of the [single-owner sync spec](README.md). Written with the Zod 4 API from the installed `zod` package (`zod/v4`). This is a sketch to fix the shapes; it was parsed against sample messages with the installed package. The module in `shared/protocol` is the authority once it exists.

The server validates everything it receives. A client validates in development builds and trusts its own server in production.

## 1. Sync channel

Described in [04](04-sync-channel.md) §2.

```ts
import { z } from 'zod/v4';

export const PROTOCOL = 1;

const seq = z.number().int().positive();
const clientId = z.string().max(64);

export const Hello = z.object({
    t: z.literal('hello'),
    protocol: z.literal(PROTOCOL),
    epoch: z.string(),
    seq: z.number().int().nonnegative(),
    resumed: z.boolean(),
    server: z.string()
});

export const VrcFrame = z.object({ t: z.literal('vrc'), seq, raw: z.string() });

export const Observed = z.object({
    t: z.literal('observed'),
    seq,
    kind: z.enum(['user', 'currentUser', 'groupInstances']),
    items: z.array(z.unknown()),
    by: clientId.nullable()
});

export const RowSet = z.enum([
    'feed.gps', 'feed.status', 'feed.bio', 'feed.avatar', 'feed.onlineOffline',
    'gamelog.location', 'gamelog.joinLeave', 'gamelog.portalSpawn', 'gamelog.videoPlay',
    'gamelog.resourceLoad', 'gamelog.event', 'gamelog.external'
]);

export const Row = z.object({
    t: z.literal('row'),
    seq,
    set: RowSet,
    rows: z.array(z.record(z.string(), z.unknown())).min(1)
});

export const Changed = z.object({
    t: z.literal('changed'),
    seq,
    set: z.enum(['friendLog', 'gamelog', 'tempAutoAccept']),
    by: clientId.nullable()
});

export const Notification = z.object({ t: z.literal('notification'), seq, json: z.unknown() });

export const Notice = z.object({
    t: z.literal('notice'),
    seq,
    level: z.enum(['info', 'success', 'warning', 'error']),
    text: z.string().max(500)
});

export const Config = z.object({
    t: z.literal('config'),
    seq,
    key: z.string(),
    value: z.unknown().optional(),
    removed: z.boolean(),
    by: clientId.nullable()
});

export const Resync = z.object({
    t: z.literal('resync'),
    reason: z.enum(['gap', 'epoch', 'overflow'])
});

export const Heartbeat = z.object({ t: z.literal('hb'), seq: z.number().int().nonnegative() });

export const ServerMessage = z.discriminatedUnion('t', [
    Hello, VrcFrame, Observed, Row, Changed, Notification, Notice, Config, Resync, Heartbeat
]);
```

`by` is null when the server caused the message itself.

## 2. Device channel

Described in [06](06-device-channel.md) §1 and §2.

```ts
const n = z.number().int().positive();
const line = z.array(z.string()).min(3); // [file, dt, type, ...args]

export const DeviceEvent = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('log'), n, replay: z.boolean(), item: line }),
    z.object({ kind: z.literal('notification-log'), n, item: line }),
    z.object({
        kind: z.literal('state'),
        n,
        at: z.iso.datetime(),
        initial: z.boolean(),
        gameRunning: z.boolean(),
        steamVRRunning: z.boolean()
    })
]);

export const DeviceHello = z.object({
    deviceId: z.uuid(),
    name: z.string().max(64),
    platform: z.enum(['windows', 'linux', 'macos']),
    stream: z.string().max(64),
    gameRunning: z.boolean(),
    steamVRRunning: z.boolean()
});

export const DeviceHelloReply = z.object({
    seat: z.boolean(),
    cursor: z.iso.datetime(),
    lastN: z.number().int().nonnegative()
});

export const DeviceBatch = z.object({
    deviceId: z.uuid(),
    stream: z.string().max(64),
    first: n,
    events: z.array(DeviceEvent).max(1000)
});

export const DeviceBatchReply = z.union([
    z.object({ acked: z.number().int().nonnegative(), wait: z.boolean().optional() }),
    z.object({ restart: z.literal(true) })
]);
```

The events in a batch are numbered `first`, `first + 1`, and so on. The server refuses a batch whose numbers do not follow one another.

## 3. RPC

Described in [04](04-sync-channel.md) §10. The request id travels in the `X-Vrcx-Request` header, next to the existing `X-Vrcx-Client`.

```ts
export const RpcRequest = z.object({
    target: z.enum(['db', 'config', 'webapi', 'usercache', 'entitycache', 'settings', 'tempAutoAccept']),
    method: z.string(),
    args: z.array(z.unknown())
});

export const RpcReply = z.union([
    z.object({ ok: z.literal(true), result: z.unknown().optional() }),
    z.object({ ok: z.literal(false), error: z.string(), unknownOutcome: z.boolean().optional() })
]);

export const SettingsPatch = z.object({
    store: z.string(),
    fields: z.record(z.string(), z.unknown())
});
```

`unknownOutcome` is set when a request to VRChat was started and the server stopped before it finished ([03](03-guarantees.md) §5). The link does not retry such a reply.
