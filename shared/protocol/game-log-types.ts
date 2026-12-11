/**
 * The two classes of VRChat log line type, as the desktop's reader and the
 * server's ingest both use them. Every `case` label of upstream's
 * `addGameLogEntry` is in exactly one list; a contract test fails on a label
 * in neither, so a new type is classed before it reaches the server.
 *
 * - Processed: the server runs the line through upstream's game-log flow. `openvr-init` and `desktop-mode` write no row
 *   but set a flag the server's game-stopped flow stores; `notification` lines go to the notification store.
 * - Device only: about the desktop itself (screenshots, stickers, its own requests) or only useful while watching the
 *   game live. The reader leaves them out of its outbox, except `vrc-quit`, which it forwards because it ends a past
 *   session in a replay; the server reads that one and passes none of them to the flow.
 */
export const PROCESSED_TYPES: ReadonlySet<string> = new Set([
    'location',
    'location-destination',
    'player-joined',
    'player-left',
    'portal-spawn',
    'video-play',
    'nowplaying',
    'vrcx',
    'resource-load-string',
    'resource-load-image',
    'event',
    'notification',
    'openvr-init',
    'desktop-mode'
]);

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
