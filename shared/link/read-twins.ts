/**
 * Read twins: a read that fetches again what a change returned. The server
 * stores a reply over 64 KiB only for a minute; a repeat after that learns
 * the change was done but not its reply (`bodyUnavailable`), so the link
 * re-reads with the twin instead of failing a change that was saved
 * (docs/specs/single-owner-sync/03-guarantees.md §5.2).
 *
 * A status change is the common case: it answers with the current user,
 * which passes 64 KiB at about 750 friends.
 */

/** One twin: a request to VRChat that changes something, and the `GET` that reads its result back. */
export type ReadTwin = {
    /** The upstream call the change comes from, for the reader. */
    name: string;
    change: { method: string; path: RegExp };
    read: { method: 'GET'; path: string };
};

export const READ_TWINS: readonly ReadTwin[] = [
    // `saveCurrentUser` (src/api/user.ts) answers with the user `GET auth/user` returns.
    {
        name: 'saveCurrentUser',
        change: { method: 'PUT', path: /\/users\/[^/?#]+$/ },
        read: { method: 'GET', path: 'auth/user' }
    }
];

type ExecuteOptions = { url?: unknown; method?: unknown; [key: string]: unknown };

/**
 * The read that re-fetches a change's reply, as the arguments of another
 * `webapi.Execute`, or null when the call has no twin.
 */
export function readTwinFor(target: string, method: string, args: readonly unknown[]): unknown[] | null {
    if (target !== 'webapi' || method !== 'Execute') {
        return null;
    }
    const options = args[0] as ExecuteOptions | undefined;
    if (typeof options?.url !== 'string' || typeof options.method !== 'string') {
        return null;
    }
    let url: URL;
    try {
        url = new URL(options.url);
    } catch {
        return null;
    }
    const verb = options.method.toUpperCase();
    const twin = READ_TWINS.find((t) => t.change.method === verb && t.change.path.test(url.pathname));
    if (!twin) {
        return null;
    }
    const base = url.pathname.replace(twin.change.path, '');
    const { body: _body, ...rest } = options;
    return [{ ...rest, url: `${url.origin}${base}/${twin.read.path}`, method: twin.read.method }];
}
