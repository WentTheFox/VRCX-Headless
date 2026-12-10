/**
 * What the server did on the user's behalf, sent to every client as a
 * `notice` (docs/specs/single-owner-sync/05-commit-gate.md).
 *
 * Upstream raises a toast in the same code that acts. Once only the server
 * acts, that toast fires only on the server, which has no screen, so the
 * server's toast stand-in (`server/src/shims/toast.ts`) hands each toast to
 * {@link relayToast}, and a toast whose text matches one of these patterns is
 * published as well as logged. The texts are fixed English strings in
 * upstream; `server/test/contract/relayed-toasts.test.ts` fails when one no
 * longer matches.
 *
 * Other server toasts, such as API errors from its own polling, stay in the log.
 */
export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

/** The toasts every client shows. */
export const RELAYED_TOASTS: readonly RegExp[] = [/^Auto invite sent to /, /^Auto declined friend request from /];

/** The longest text a notice carries (the message schema's limit). */
const MAX_TEXT = 500;

/** The hub's `publish`: a notice as `shared/protocol/messages.ts` describes it, without its `seq`. */
export type PublishNotice = (message: { t: 'notice'; kind: string; [key: string]: unknown }) => unknown;

let publish: PublishNotice | null = null;

/** Connects the notices to the sync hub; null disconnects them. */
export function setNoticePublisher(next: PublishNotice | null): void {
    publish = next;
}

/** Whether a toast with this text is one every client shows. */
export function isRelayedToast(text: string): boolean {
    return RELAYED_TOASTS.some((pattern) => pattern.test(text));
}

/** Publishes a toast the server raised, when it is one every client shows. */
export function relayToast(level: ToastLevel, text: string): void {
    if (publish === null || !isRelayedToast(text)) {
        return;
    }
    publish({ t: 'notice', kind: 'toast', level, text: text.slice(0, MAX_TEXT) });
}
