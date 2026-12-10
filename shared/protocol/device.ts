/**
 * The device channel, `/api/device/*`: how a desktop sends its game-log lines
 * and game state to the server, numbered and acknowledged, and the two actions
 * a desktop may take on the game seat. Only a desktop's bearer session may use
 * these routes; a browser's cookie is refused.
 */
import { z } from 'zod/v4';

const n = z.number().int().positive();
/** A parsed log line as LogWatcher gives it: `[file, dt, type, ...args]`. */
const line = z.array(z.string()).min(3);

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

export const DeviceHelloReply = z
    .object({
        /** Whether this device holds the game seat. */
        seat: z.boolean(),
        /** The time the reader re-reads its log from. */
        cursor: z.iso.datetime(),
        lastN: z.number().int().nonnegative(),
        // The lowest number the reader may give its next new event; it numbers from
        // max(nextN, highest n in its outbox + 1), so events it still holds keep theirs.
        nextN: n
    })
    .refine((reply) => reply.nextN >= reply.lastN + 1, { message: 'nextN must be at least lastN + 1' });

/** The largest batch the server accepts. The reader sends at most 500, leaving room for a later reader. */
export const MAX_DEVICE_BATCH_EVENTS = 1000;

export const DeviceBatch = z.object({
    deviceId: z.uuid(),
    stream: z.string().max(64),
    first: n,
    // The device's state now, on every batch, so the server learns it even from one it refuses.
    gameRunning: z.boolean(),
    steamVRRunning: z.boolean(),
    events: z.array(DeviceEvent).max(MAX_DEVICE_BATCH_EVENTS)
});

export const DeviceBatchReply = z.union([
    z.object({ acked: z.number().int().nonnegative(), wait: z.boolean().optional() }),
    z.object({ restart: z.literal(true) })
]);

/** Closes that device's session, stamped with the server's time. */
export const ReleaseSeat = z.object({ deviceId: z.uuid() });
/** `released` is false when the device held no seat. */
export const ReleaseSeatReply = z.object({ released: z.boolean() });

/** Removes a device from the server's list; a device that holds the seat is released first. */
export const ForgetDevice = z.object({ deviceId: z.uuid() });
/** `forgotten` is false when the server did not know the device. */
export const ForgetDeviceReply = z.object({ forgotten: z.boolean() });

export type DeviceEventType = z.infer<typeof DeviceEvent>;
export type DeviceHelloType = z.infer<typeof DeviceHello>;
export type DeviceHelloReplyType = z.infer<typeof DeviceHelloReply>;
export type DeviceBatchType = z.infer<typeof DeviceBatch>;
export type DeviceBatchReplyType = z.infer<typeof DeviceBatchReply>;
export type ReleaseSeatType = z.infer<typeof ReleaseSeat>;
export type ReleaseSeatReplyType = z.infer<typeof ReleaseSeatReply>;
export type ForgetDeviceType = z.infer<typeof ForgetDevice>;
export type ForgetDeviceReplyType = z.infer<typeof ForgetDeviceReply>;
