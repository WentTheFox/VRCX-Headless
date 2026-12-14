/**
 * Headless stand-in for `vue-sonner`.
 *
 * `src/services/request.js`, `src/services/websocket.js` and 13 coordinators
 * report every API failure by raising a toast. There is no UI here, so they
 * become structured log lines. The few that say what the server did on the
 * user's behalf (an automatic invite, say) are also sent to every client as a
 * notice (`server/src/commit/notices.ts`), so each client shows them.
 *
 * The call signature is `toast.error(message, { description, position })`, plus
 * `toast(message)` used directly — hence the callable object.
 */
import { relayToast, type ToastLevel } from '../commit/notices.ts';
import { log } from '../log.ts';

function channel(
    logLevel: string,
    toastLevel: ToastLevel | null
): (message: unknown, options?: { description?: string }) => void {
    return (message, options) => {
        const text = typeof message === 'string' ? message : JSON.stringify(message);
        log[logLevel](`toast: ${text}`, options?.description);
        if (toastLevel !== null && typeof message === 'string') {
            relayToast(toastLevel, message);
        }
    };
}

export function toast(message: unknown, options?: { description?: string }) {
    channel('info', 'info')(message, options);
}

toast.success = channel('info', 'success');
toast.info = channel('info', 'info');
toast.message = channel('info', 'info');
toast.warning = channel('warn', 'warning');
toast.error = channel('error', 'error');
toast.loading = channel('debug', null);
toast.dismiss = () => {};
toast.custom = channel('info', null);
toast.promise = (promise) => promise;

export default toast;
