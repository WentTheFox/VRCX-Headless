/**
 * The toasts the server raises when it acts on the user's behalf, which every
 * client shows as a `notice` (`server/src/commit/notices.ts`). The texts are
 * fixed English strings in upstream; `server/test/contract/relayed-toasts.test.ts`
 * fails when one no longer matches.
 */

/** A print the old-print clean-up deleted (`stores/gallery.js`). */
export const OLD_PRINT_DELETED_TOAST = /^Old print automatically deleted: /;

/** The toasts every client shows. */
export const RELAYED_TOASTS: readonly RegExp[] = [
    /^Auto invite sent to /,
    /^Auto declined friend request from /,
    /^Status automatically changed to /,
    OLD_PRINT_DELETED_TOAST
];
