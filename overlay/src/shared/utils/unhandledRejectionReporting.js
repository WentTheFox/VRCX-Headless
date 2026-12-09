import { toast } from 'vue-sonner';

import { shouldReportUnhandledRejection } from './unhandledRejection.js';

/**
 * Phase 6 part 2: `database`/`configRepository`'s ~86 fire-and-forget write
 * call sites across `src/**` were audited (see CLAUDE.md §9) and found to
 * contain no correctness bugs — upstream never consumed their return value
 * either, by design. What *was* missing is that a failed write is
 * completely silent client-side: on the server these calls run in-process
 * and a thrown error surfaces normally, but on `WEB`/the Electron client
 * they're RPC calls returning a rejected promise nothing awaits, which
 * Node/the browser would otherwise just drop. This is the one generic
 * catch-all for that gap, reusing the same `vue-sonner` toast convention
 * `src/services/request.js` and 13 coordinators already use for API
 * failures, rather than inventing new UX.
 *
 * Errors `$throw` (`src/services/request.js`) made are skipped: it already
 * toasted them or hid them on purpose. See `shouldReportUnhandledRejection`.
 *
 * Not installed on the `WINDOWS`/CefSharp branch: `window.SQLite` is real
 * and local there, so upstream's original fire-and-forget assumption still
 * holds — there is no RPC hop to swallow a rejection, and adding this
 * listener would just be toast noise for a gap that branch doesn't have.
 */
export function installUnhandledRejectionReporting() {
    window.addEventListener('unhandledrejection', (event) => {
        console.error('Unhandled rejection', event.reason);
        // client-web/shims/app-api.ts's Proxy already toasts unimplemented-
        // capability errors itself, at throw time, specifically so a call
        // site that catches and swallows the rejection still surfaces one —
        // this listener exists for the complementary case, a rejection
        // *nothing* handles. Without the alreadyToasted check both fire for
        // the same failure, since a rejection nothing catches is both
        // "thrown by the Proxy" and "unhandled".
        // It also skips request.js's own API errors, which `$throw` already
        // toasted or deliberately hid (see unhandledRejection.js).
        if (!shouldReportUnhandledRejection(event.reason)) {
            return;
        }
        const message = event.reason instanceof Error ? event.reason.message : String(event.reason);
        toast.error(`Something went wrong: ${message}`);
    });
}
