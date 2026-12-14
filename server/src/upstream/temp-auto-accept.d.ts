/**
 * The temporary auto-accept list, which the server holds. The fork's overlay
 * module.
 */

/** @upstream shared/utils/tempAutoAccept.js setTempAutoAcceptEnabled */
export type SetTempAutoAcceptEnabled = (enabled: boolean) => void;

/** @upstream shared/utils/tempAutoAccept.js setTempAutoAcceptUserIds */
export type SetTempAutoAcceptUserIds = (userIds: unknown) => void;
