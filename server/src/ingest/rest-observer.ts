/**
 * What the server learns from the VRChat answers clients fetch through it.
 *
 * Every answer that passes through the WebApi shim is classified by its
 * method, route and query. When a client made the request, the server
 * applies the answer to its own stores too (`rest-apply.ts`), so the rows
 * and behaviour it derives (a status change in the feed, a group change, a
 * notification) do not wait for the server's own next poll. A change to the
 * user's VRChat favourites is not applied as objects: it re-runs the
 * server's favourites refresh (`favourites-refresh.ts`).
 *
 * Every classified answer is published as one `observed` message: `by` the
 * client that fetched it, which applied it already and ignores the message,
 * or `null` for the server's own fetch, which every client applies. What the
 * server's catch-up fetches is tagged `catchUp` (`catch-up-scope.ts`).
 *
 * Only VRChat's own answers count: the final URL must be on the API origin,
 * reached without leaving it, as for the server's caches. A client can send
 * a request anywhere, and a planted "user" from another host must not reach
 * every client.
 */
import { log } from '../log.ts';
import { currentCaller, runAsServer, SERVER_CALLER } from '../rpc-caller.ts';
import { runAsSeparateCaller } from '../db/scopes.ts';
import { vrchatApiBasePath, vrchatApiOrigin } from '../vrchat-origin.ts';
import { noteFavouritesRemoteChange } from './favourites-refresh.ts';
import { isCatchUp } from './catch-up-scope.ts';
import { applyRestItems, type ObservedKind, type RestApplyFunctions } from './rest-apply.ts';
import { asText } from '../../../shared/protocol/text.ts';

export type { ObservedKind } from './rest-apply.ts';

/** What an answer is: one of the observed kinds, a favourites change, or nothing the server follows. */
export type ResponseClass = ObservedKind | 'favourites' | null;

/** One classified answer, with the objects it carried. */
export type ObservedResponse = { kind: ObservedKind; items: unknown[] };

const USER_ID = 'usr_[^/]+';
const GROUP_ID = 'grp_[^/]+';
const AVATAR_ID = 'avtr_[^/]+';

/**
 * Routes the server follows, relative to the API base path. `me` marks a
 * route about the signed-in user, taken only when the path's id is that
 * user's: another user's group list carries their `isRepresenting`, which
 * `applyGroup` would write onto the current user's membership.
 */
const ROUTES: { method: string; path: RegExp; kind: ObservedKind | 'favourites'; me?: true }[] = [
    { method: 'GET', path: new RegExp(`^/users/(${USER_ID})$`), kind: 'user' },
    { method: 'GET', path: /^\/auth\/user\/friends$/, kind: 'user' },
    { method: 'GET', path: /^\/users$/, kind: 'user' },
    { method: 'GET', path: /^\/auth\/user$/, kind: 'currentUser' },
    { method: 'PUT', path: new RegExp(`^/users/(${USER_ID})$`), kind: 'currentUser', me: true },
    { method: 'POST', path: new RegExp(`^/users/(${USER_ID})/(?:addTags|removeTags)$`), kind: 'currentUser', me: true },
    { method: 'PUT', path: new RegExp(`^/avatars/${AVATAR_ID}/(?:select|selectfallback)$`), kind: 'currentUser' },
    { method: 'GET', path: new RegExp(`^/profile/(${USER_ID})$`), kind: 'publicProfile' },
    { method: 'GET', path: new RegExp(`^/groups/${GROUP_ID}$`), kind: 'group' },
    { method: 'GET', path: new RegExp(`^/users/(${USER_ID})/groups$`), kind: 'groupList', me: true },
    { method: 'GET', path: /^\/auth\/user\/notifications$/, kind: 'notification' },
    { method: 'GET', path: /^\/notifications$/, kind: 'notificationV2' },
    { method: 'GET', path: new RegExp(`^/users/(${USER_ID})/instances/groups$`), kind: 'groupInstances', me: true },
    { method: 'POST', path: /^\/favorites$/, kind: 'favourites' },
    { method: 'DELETE', path: /^\/favorites\/[^/]+$/, kind: 'favourites' },
    { method: 'PUT', path: /^\/favorite\/group\/[^/]+\/[^/]+\/[^/]+$/, kind: 'favourites' },
    { method: 'DELETE', path: /^\/favorite\/group\/[^/]+\/[^/]+\/[^/]+$/, kind: 'favourites' }
];

/** Upstream sends `hidden=true` as the string its params serialise to. */
function isHiddenFriendRequestQuery(query: URLSearchParams): boolean {
    return query.get('type') === 'friendRequest' && query.get('hidden') === 'true';
}

/**
 * @param stayedOnOrigin Whether every hop of the request went to the API origin
 * @param currentUserId The server's signed-in user, or null when it is not signed in
 */
export function classifyResponse({
    method,
    finalUrl,
    status,
    stayedOnOrigin,
    currentUserId
}: {
    method: string;
    finalUrl: string;
    status: number;
    stayedOnOrigin: boolean;
    currentUserId: string | null;
}): ResponseClass {
    const url = URL.parse(finalUrl);
    const origin = vrchatApiOrigin();
    if (!stayedOnOrigin || !url || origin === null || url.origin !== origin) {
        return null;
    }
    if (status < 200 || status > 299) {
        return null;
    }
    const base = vrchatApiBasePath();
    if (!url.pathname.startsWith(`${base}/`)) {
        return null;
    }
    const route = url.pathname.slice(base.length).replace(/\/+$/, '');
    const upperMethod = method.toUpperCase();
    for (const candidate of ROUTES) {
        if (candidate.method !== upperMethod) {
            continue;
        }
        const match = candidate.path.exec(route);
        if (!match) {
            continue;
        }
        if (candidate.me && (currentUserId === null || match[1] !== currentUserId)) {
            return null;
        }
        if (candidate.kind === 'notification' && isHiddenFriendRequestQuery(url.searchParams)) {
            return 'hiddenFriendRequest';
        }
        return candidate.kind;
    }
    return null;
}

/** The objects an answer of `kind` carries, as the clients apply them. */
function itemsOf(kind: ObservedKind, route: string, json: any): unknown[] | null {
    const isList = Array.isArray(json);
    const isObject = json !== null && typeof json === 'object' && !isList;
    switch (kind) {
        case 'user':
            if (route.startsWith('/users/usr_')) {
                // As `getUser` stamps the answer before applying it.
                return isObject ? [{ ...json, $lastFetch: Date.now() }] : null;
            }
            return isList ? json : null;
        case 'publicProfile':
            // As `getPublicProfile` stamps the answer before applying it.
            return isObject ? [{ ...json, $lastFetch: Date.now() }] : null;
        case 'currentUser':
            // An answer that asks for a second factor names no user.
            return isObject && typeof json.id === 'string' ? [json] : null;
        case 'group':
        case 'groupInstances':
            return isObject ? [json] : null;
        case 'groupList':
        case 'notification':
        case 'hiddenFriendRequest':
        case 'notificationV2':
            return isList ? json : null;
        default:
            return null;
    }
}

type ObserverContext = {
    /** The server's signed-in user, or null while it is signed out. */
    currentUserId: () => string | null;
    /** The upstream functions, once the server's stores are up; until then nothing is applied. */
    apply: RestApplyFunctions | null;
    /** A client changed the user's VRChat favourites. */
    onFavouritesChanged: () => void;
    /** The sync hub's publish; until it is given nothing is sent. */
    publish:
        | ((message: {
              t: 'observed';
              kind: ObservedKind;
              items: unknown[];
              by: string | null;
              catchUp?: true;
          }) => void)
        | null;
};

const NO_CONTEXT: ObserverContext = {
    currentUserId: () => null,
    apply: null,
    onFavouritesChanged: noteFavouritesRemoteChange,
    publish: null
};

let context: ObserverContext = NO_CONTEXT;

/**
 * Connects the observer to the server's stores.
 *
 * @returns Disconnects it again
 */
export function installRestObserver(next: Partial<ObserverContext>): () => void {
    context = { ...NO_CONTEXT, ...next };
    return () => {
        context = NO_CONTEXT;
    };
}

/**
 * Called by the WebApi shim with every answer, once per request sent.
 * Applies a client's answer on the server; never changes the answer, and
 * never throws.
 *
 * @param finalUrl The URL of the last hop
 * @param stayedOnOrigin Whether every hop went to the API origin
 * @returns The classified objects, or null for an answer the server does not follow
 */
export function observeResponse(
    options: { method?: unknown },
    finalUrl: string,
    result: { Item1: number; Item2: string },
    stayedOnOrigin: boolean,
    {
        serverApplies = () => false
    }: {
        /** Asked when the apply runs: the server's own call shared the request, and upstream's code applies the answer. */
        serverApplies?: () => boolean;
    } = {}
): ObservedResponse | null {
    try {
        const method = asText(options?.method ?? 'GET');
        const currentUserId = context.currentUserId();
        const kind = classifyResponse({ method, finalUrl, status: result.Item1, stayedOnOrigin, currentUserId });
        if (kind === null) {
            return null;
        }
        const fromClient = currentCaller() !== SERVER_CALLER;
        if (kind === 'favourites') {
            if (fromClient) {
                context.onFavouritesChanged();
            }
            return null;
        }
        const base = vrchatApiBasePath();
        const route = new URL(finalUrl).pathname.slice(base.length);
        const items = itemsOf(kind, route, JSON.parse(result.Item2));
        if (items === null || items.length === 0) {
            return null;
        }
        // The server's own answers went through upstream's code already. Deferred,
        // so the client's reply is not held up by the apply.
        if (fromClient) {
            setImmediate(() => {
                if (!serverApplies()) {
                    applyForClient(kind, items, currentUserId);
                }
            });
        }
        context.publish?.({
            t: 'observed',
            kind,
            items,
            by: clientIdOf(currentCaller()),
            ...(isCatchUp() ? { catchUp: true as const } : {})
        });
        return { kind, items };
    } catch (err) {
        log.warn('Could not observe a VRChat answer', { message: err instanceof Error ? err.message : String(err) });
        return null;
    }
}

/** The client id a caller names, or null for the server or a client that did not name itself. */
function clientIdOf(caller: string): string | null {
    return caller.startsWith('client:') ? caller.slice('client:'.length) : null;
}

function applyForClient(kind: ObservedKind, items: unknown[], currentUserId: string | null) {
    const fns = context.apply;
    if (fns === null) {
        return;
    }
    // Signed out, `applyCurrentUser` would run the first-login flow and leave
    // the server half signed in; the server signs itself in properly instead.
    const applicable =
        kind === 'currentUser'
            ? items.filter((item: any) => currentUserId !== null && item?.id === currentUserId)
            : items;
    if (applicable.length === 0) {
        return;
    }
    // As the server, in a database scope of its own: the rows it derives and
    // any request it makes are the server's, not part of the client's call.
    runAsServer(() =>
        runAsSeparateCaller(
            () => {
                try {
                    applyRestItems(kind, applicable, fns);
                } catch (err) {
                    log.warn('Could not apply an answer a client fetched', {
                        kind,
                        message: err instanceof Error ? err.message : String(err)
                    });
                }
            },
            { lane: 'interactive' }
        )
    );
}
