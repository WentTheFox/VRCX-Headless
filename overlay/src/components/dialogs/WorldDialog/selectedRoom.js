/**
 * Whether a row of the world dialog's instance list is the instance the dialog
 * was opened from. A dialog opened for a world alone has no such row.
 *
 * @param {{ location: string }} room
 * @param {{ $location?: { instanceId?: string; tag?: string } }} worldDialog
 * @returns {boolean}
 */
export function isSelectedRoom(room, worldDialog) {
    const { instanceId, tag } = worldDialog.$location || {};
    return Boolean(instanceId) && room.location === tag;
}
