/**
 * While a client applies a notification the server observed, the server has
 * already written it: `handleNotification` and `handleNotificationV2` would
 * otherwise send their writes again, from every client, for every
 * notification on the page. Both
 * database shims (`client-web/shims/database.ts`,
 * `client-desktop/shims/database.ts`) answer those writes with nothing while
 * the scope is open. Both handlers make their calls before they return, so a
 * synchronous scope covers them.
 */

/** The writes the server has made for a notification it applied. */
const SERVER_WRITTEN: ReadonlySet<string> = new Set([
    'addNotificationToDatabase',
    'addNotificationV2ToDatabase',
    'recordNotificationDelivery'
]);

/** Whether `method` is one of the writes the server makes for a notification it applied. */
export function isServerWrittenNotificationMethod(method: string): boolean {
    return SERVER_WRITTEN.has(method);
}

let depth = 0;

/** Runs `fn` with the client's notification writes answered empty. */
export function withServerWrittenNotifications<T>(fn: () => T): T {
    depth += 1;
    try {
        return fn();
    } finally {
        depth -= 1;
    }
}

/** Whether a database call of `method` made now is one the server has already made. */
export function isServerWrittenNotificationCall(method: string): boolean {
    return depth > 0 && SERVER_WRITTEN.has(method);
}
