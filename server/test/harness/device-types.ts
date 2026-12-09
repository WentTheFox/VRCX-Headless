/**
 * The device channel's messages, as the scripted device sends and reads them.
 *
 * Local types for now: once the protocol's shared schemas exist, they replace
 * these, and the scripted device imports them from there instead. Kept to the
 * shapes in docs/specs/single-owner-sync/appendix-b-schemas.md, "Device
 * channel".
 */

/** One parsed log line: `[file, dt, type, ...args]`. */
export type DeviceLine = string[];

export type DeviceLogEvent = { kind: 'log'; n: number; replay: boolean; item: DeviceLine };
export type DeviceNotificationEvent = { kind: 'notification-log'; n: number; item: DeviceLine };
export type DeviceStateEvent = {
    kind: 'state';
    n: number;
    /** The device's time, ISO 8601. */
    at: string;
    initial: boolean;
    gameRunning: boolean;
    steamVRRunning: boolean;
};

export type DeviceEvent = DeviceLogEvent | DeviceNotificationEvent | DeviceStateEvent;

export type DevicePlatform = 'windows' | 'linux' | 'macos';

export type DeviceHello = {
    deviceId: string;
    name: string;
    platform: DevicePlatform;
    stream: string;
    gameRunning: boolean;
    steamVRRunning: boolean;
};

export type DeviceHelloReply = {
    seat: boolean;
    /** The time to re-read the log from. */
    cursor: string;
    /** The last event number the server has processed for this stream, or 0. */
    lastN: number;
    /** The lowest number the device may give its next new event. */
    nextN: number;
};

export type DeviceBatch = {
    deviceId: string;
    stream: string;
    first: number;
    gameRunning: boolean;
    steamVRRunning: boolean;
    events: DeviceEvent[];
};

export type DeviceBatchAcked = { acked: number; wait?: boolean };
export type DeviceBatchRestart = { restart: true };
export type DeviceBatchReply = DeviceBatchAcked | DeviceBatchRestart;

/** What a reader sends at most per request; the server accepts up to 1,000. */
export const READER_BATCH_MAX = 500;
export const SERVER_BATCH_MAX = 1000;

/**
 * Log line types only the desktop needs. The reader drops them before they reach the outbox, so they take no number,
 * except `vrc-quit`, which it forwards because it ends a past session in a replay.
 */
export const DEVICE_ONLY_TYPES: ReadonlySet<string> = new Set([
    'screenshot',
    'api-request',
    'sticker-spawn',
    'vrc-quit',
    'udon-exception',
    'video-sync',
    'avatar-change',
    'photon-id'
]);

/** Whether the reader forwards a line of this type to the server. */
export function isForwardedType(type: string): boolean {
    return type === 'vrc-quit' || !DEVICE_ONLY_TYPES.has(type);
}

export const DEVICE_ROUTES = {
    hello: '/api/device/hello',
    events: '/api/device/events',
    releaseSeat: '/api/device/release-seat',
    forget: '/api/device/forget'
} as const;
