/**
 * Fork-owned: decides whether `installUnhandledRejectionReporting()`
 * (src/plugins/interopApi.js) should toast an unhandled rejection.
 *
 * Errors made by `$throw` in src/services/request.js are marked
 * `fromRequest`. `$throw` has already chosen whether to toast them: it shows
 * real API failures and hides expected ones (a 404 on `groups/<id>`, a
 * bailed repeat GET, ...). One still reaches this handler when a caller
 * rethrows it after handling it, e.g. `showGroupDialog`'s `.catch`, which
 * toasts its own "load failed" and then throws the error on. Toasting it
 * again would show the hidden ones and double the shown ones.
 *
 * @param {unknown} reason
 * @returns {boolean}
 */
export function shouldReportUnhandledRejection(reason) {
    if (reason === null || typeof reason !== 'object') {
        return true;
    }
    const { alreadyToasted, fromRequest } = /** @type {any} */ (reason);
    return !alreadyToasted && !fromRequest;
}
