/**
 * Headless implementation of the `window.WebApi` contract.
 *
 * A behavioural port of Dotnet/WebApi.cs onto Node's global `fetch`.
 * `src/services/webapi.js` is the only consumer and is used unmodified.
 *
 * Because both `LINUX` and `WINDOWS` are false on the server (see globals.js),
 * `src/services/webapi.js` takes the **non-LINUX** branch:
 *
 *     const item = await WebApi.Execute(options);
 *     if (item.Item1 === -1) throw item.Item2; // a bare STRING, not Error
 *     return { status: item.Item1, data: item.Item2 };
 *
 * So `Execute` returns a `{Item1, Item2}` tuple and never throws; transport
 * failures come back as `Item1 === -1` with the message in `Item2`. Throwing an
 * `Error` object instead would be swallowed: `$throw` in
 * `src/services/request.js` does `typeof error === 'string' ? error :
 * JSON.stringify(error)`, and an Error stringifies to `{}`.
 *
 * Responses also feed the server's caches of users, worlds, avatars and groups
 * and its Discord-id table, but only those fetched from the VRChat API origin
 * the server uses (`vrchat-origin.ts`) without leaving it on any hop: a
 * client's request can reach any host, which could otherwise plant
 * rows that every client and the public API then read. The same answers are
 * classified for REST observation (`ingest/rest-observer.ts`): one a client
 * fetched is applied to the server's own stores as well.
 *
 * Identical `GET`s in flight at the same moment, the server's own included,
 * share one request: several clients catching up together then cost one
 * fetch per page. There is no cache beyond that; an answer is never reused
 * once it has arrived, so it cannot be stale after a write.
 */
import { currentIngestContext, outsideIngestContext } from '../ingest/context.ts';
import { lookedUpUser, lookupBudget } from '../ingest/lookup-budget.ts';
import { recordFromResponseBody } from '../discord-ids.ts';
import { recordFromResponse as recordEntityFromResponse } from '../entity-cache.ts';
import { recordFromResponse as recordUserFromResponse } from '../user-cache.ts';
import { runAsSeparateCaller } from '../db/scopes.ts';
import { observeResponse } from '../ingest/rest-observer.ts';
import { log } from '../log.ts';
import { currentCaller, SERVER_CALLER } from '../rpc-caller.ts';
import type { ExecutePolicy } from '../rpc-access.ts';
import { NO_SAVED_PASSWORD, PASSWORD_PLACEHOLDER } from '../saved-credentials.ts';
import { vrchatApiOrigin } from '../vrchat-origin.ts';
import { asText } from '../../../shared/protocol/text.ts';

type ExecuteResult = { Item1: number; Item2: string };

/**
 * What `#send` learnt about the request it made: the URL of the last hop, and
 * whether every hop went to the VRChat API origin.
 */
/** How long a shared `GET` may take, redirects and body included, before every caller gets a failure. */
export const SHARED_REQUEST_TIMEOUT_MS = 30_000;

/** How long a client's request that is not shared may take, redirects and body included. */
export const CLIENT_REQUEST_TIMEOUT_MS = 120_000;

/**
 * The largest answer a client's request may bring back. It is held whole in
 * the server's memory (and as base64 for binary), so a client must not be able
 * to make it read without end.
 */
export const MAX_CLIENT_RESPONSE_BYTES = 64 * 1024 * 1024;

export const RESPONSE_TOO_LARGE = `Refused: the answer is larger than ${MAX_CLIENT_RESPONSE_BYTES / 1024 / 1024} MiB`;

/** What a shared `GET` did, for the callers that joined it. */
type SharedTrace = {
    /** Every URL the request went to, the first included. */
    hops: string[];
    /** The starting caller's policy refused a hop, so nothing answered it. */
    policyRefused: boolean;
};

type SharedRequest = {
    trace: SharedTrace;
    result: Promise<ExecuteResult>;
    /** The server's own call joined it: upstream's code applies the answer, so the REST observer must not. */
    serverJoined: boolean;
};

type SendOutcome = {
    result: ExecuteResult;
    finalUrl: string;
    stayedOnOrigin: boolean;
    /** Whether the request went without the jar's `auth` cookie and no response set a new one. */
    sessionNotSent: boolean;
    /** Whether a hop changed the jar's `auth` cookie, as a login or logout does. */
    sessionChanged: boolean;
};

/**
 * Cookies a client's login with a typed password goes without, as upstream
 * clears the cookies before it logs in. VRChat answers `auth/user` from the
 * session cookie and ignores the Basic header when one is sent, so with the
 * jar's session attached the login would land in whichever account the jar
 * holds: adding an account while signed in as another would not switch.
 */
const PASSWORD_LOGIN_OMITTED_COOKIES = ['auth', 'twoFactorAuth'];

/**
 * What a saved-account login goes without when the jar is signed in as
 * another account (or as no one the shim knows), so the click switches
 * accounts. The device's `twoFactorAuth` cookie stays, as it does for
 * upstream's saved-account login.
 */
const SWITCH_LOGIN_OMITTED_COOKIES = ['auth'];

/** Matches Dotnet/WebApi.cs:86. */
const MAX_REDIRECTS = 20;

/**
 * A response's body, or null once it passes `maxBytes`: then the rest is not
 * read, and the connection is cancelled.
 */
async function readLimited(response: Response, maxBytes: number): Promise<Buffer | null> {
    if (!Number.isFinite(maxBytes)) {
        return Buffer.from(await response.arrayBuffer());
    }
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
        await response.body?.cancel().catch(() => {});
        return null;
    }
    if (response.body === null) {
        return Buffer.alloc(0);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = response.body.getReader();
    for (;;) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the body arrives one chunk at a time
        const { done, value } = await reader.read();
        if (done) {
            return Buffer.concat(chunks, total);
        }
        total += value.byteLength;
        if (total > maxBytes) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- leaves the loop
            await reader.cancel().catch(() => {});
            return null;
        }
        chunks.push(value);
    }
}

/**
 * Upload variants of the request. `Dotnet/WebApi.cs` builds multipart bodies
 * for these; no server-side call site reaches them yet, so they fail loudly
 * rather than silently doing the wrong thing.
 */
const UPLOAD_FLAGS = ['uploadImage', 'uploadImageLegacy', 'uploadImagePrint', 'uploadFilePUT'];

/**
 * A `Basic` header's username and password, decoded as upstream encodes them
 * (`btoa` of the URI-encoded `username:password`, `src/stores/auth.js`'s
 * `authLogin`).
 */
function decodeBasic(value: unknown): { username: string; password: string } | null {
    const match = typeof value === 'string' ? /^Basic\s+(\S+)$/i.exec(value) : null;
    if (!match) {
        return null;
    }
    try {
        const decoded = atob(match[1]);
        const colon = decoded.indexOf(':');
        if (colon < 0) {
            return null;
        }
        return {
            username: decodeURIComponent(decoded.slice(0, colon)),
            password: decodeURIComponent(decoded.slice(colon + 1))
        };
    } catch {
        return null;
    }
}

/** The username of a `Basic` header whose password is the saved-password placeholder. */
function placeholderLoginUser(value: string): string | null {
    const login = decodeBasic(value);
    return login?.password === PASSWORD_PLACEHOLDER ? login.username : null;
}

function authorizationOf(headers: Record<string, unknown>): unknown {
    const key = Object.keys(headers).find((name) => name.toLowerCase() === 'authorization');
    return key === undefined ? undefined : headers[key];
}

function isAuthUserGet(options: Record<string, any>): boolean {
    const url = URL.parse(String(options.url));
    return !!url && String(options.method ?? 'GET').toUpperCase() === 'GET' && /\/auth\/user\/?$/.test(url.pathname);
}

/** The username and password of a client's `auth/user` login with a password it typed (not the placeholder). */
function typedPasswordLogin(options: Record<string, any>, headers: Record<string, unknown>) {
    if (!isAuthUserGet(options)) {
        return null;
    }
    const login = decodeBasic(authorizationOf(headers));
    return login && login.password && login.password !== PASSWORD_PLACEHOLDER ? login : null;
}

/**
 * The key identical `GET`s share a request under, or null for a request that
 * is never shared: anything but a plain `GET`, and a login, whose cookies
 * and password are its own.
 */
function sharedRequestKey(options: Record<string, any>): string | null {
    if (String(options.method ?? 'GET').toUpperCase() !== 'GET' || options.body !== undefined) {
        return null;
    }
    if (UPLOAD_FLAGS.some((flag) => options[flag])) {
        return null;
    }
    const headers = parseHeaders(options.headers);
    if (authorizationOf(headers) !== undefined) {
        return null;
    }
    const sorted = Object.entries(headers)
        .map(([name, value]) => [name.toLowerCase(), String(value)])
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return JSON.stringify([String(options.url), sorted]);
}

function parseHeaders(headers: unknown): Record<string, string> {
    if (!headers || typeof headers !== 'object') {
        return {};
    }
    if (headers instanceof Map) {
        return Object.fromEntries(headers.entries());
    }
    return { ...headers };
}

/**
 * Node's `fetch` collapses refused connections, DNS failures, timeouts and TLS
 * errors into a bare "fetch failed", with the real reason nested in
 * `err.cause` (often several levels deep, or an AggregateError). Without it the
 * toast and log say nothing actionable.
 */
export function describeFetchError(err: any): string {
    const base = err?.message ?? String(err);
    const reasons = [];
    const seen = new Set();
    let cause = err?.cause;
    while (cause && !seen.has(cause)) {
        seen.add(cause);
        const parts = [cause.code, cause.message].filter(Boolean).filter((part, i, all) => all.indexOf(part) === i);
        if (cause.errors?.length) {
            parts.push(...cause.errors.map((e) => [e.code, e.message].filter(Boolean).join(' ')));
        }
        if (parts.length) reasons.push(parts.join(' '));
        cause = cause.cause;
    }
    const detail = [...new Set(reasons)].join(': ');
    return detail && !base.includes(detail) ? `${base} (${detail})` : base;
}

/**
 * The account a session's `auth/user` named: the VRChat API origin and the
 * user id. `switched` is set when a new login cookie changed the session to
 * another account.
 */
export type SessionUser = { origin: string; id: string; switched?: true };

const clientSignInListeners: Set<(user: SessionUser) => void> = new Set();

/**
 * Called when a client's proxied `GET auth/user` succeeds: the jar now holds
 * a working session, which the server, if it is signed out, can restore at
 * once (`restoreNow` in session.ts) instead of on its next retry. A login as
 * another account also closes the sync sessions so clients rebuild.
 *
 * @returns Removes the listener
 */
export function onClientSignedIn(listener: (user: SessionUser) => void): () => void {
    clientSignInListeners.add(listener);
    return () => clientSignInListeners.delete(listener);
}

export class WebApiShim {
    #cookies: import('../cookies.ts').CookieStore;
    #userAgent: string;
    /**
     * The account the jar's session belongs to, from the last `auth/user`
     * answer that named one, or null once the session may have changed since.
     */
    #sessionUser: { origin: string; id: string } | null = null;
    /**
     * The last account any `auth/user` answer named, kept across a cookie
     * reset so a later login that changes the auth cookie can tell whether it
     * switched accounts.
     */
    #lastSignedInUser: { origin: string; id: string } | null = null;
    /** Identical `GET`s in flight, by {@link sharedRequestKey}; each leaves when it settles. */
    #inFlight: Map<string, SharedRequest> = new Map();

    constructor({ cookies, userAgent }: { cookies: import('../cookies.ts').CookieStore; userAgent: string }) {
        this.#cookies = cookies;
        this.#userAgent = userAgent;
    }

    /**
     * @param rpcPolicy Given for a client's call over RPC only: it decides
     *   where each hop may go, and completes a login that carries the
     *   saved-password placeholder
     */
    async Execute(options: Record<string, any>, rpcPolicy?: ExecutePolicy): Promise<ExecuteResult> {
        const budget = rpcPolicy === undefined ? lookupBudget() : null;
        if (budget !== null && currentIngestContext() !== null && lookedUpUser(options) !== null) {
            // A lookup a device line caused: skipped for a replayed line, and bounded for a live one.
            const skipped = budget.check(options);
            if (skipped !== null) {
                return { Item1: -1, Item2: skipped };
            }
            const result = await outsideIngestContext(() => this.#executeShared(options, rpcPolicy));
            budget.noteResult(options, result.Item1);
            return result;
        }
        return this.#executeShared(options, rpcPolicy);
    }

    async #executeShared(options: Record<string, any>, rpcPolicy?: ExecutePolicy): Promise<ExecuteResult> {
        const key = sharedRequestKey(options ?? {});
        if (key === null) {
            return this.#execute(options, rpcPolicy);
        }
        const refusal = rpcPolicy?.checkUrl(String(options.url));
        if (refusal) {
            return { Item1: -1, Item2: refusal };
        }
        const pending = this.#inFlight.get(key);
        if (pending !== undefined) {
            return this.#join(pending, options, rpcPolicy);
        }
        const shared: SharedRequest = {
            trace: { hops: [], policyRefused: false },
            result: null,
            serverJoined: false
        };
        shared.result = this.#execute(options, rpcPolicy, shared).finally(() => {
            if (this.#inFlight.get(key) === shared) {
                this.#inFlight.delete(key);
            }
        });
        this.#inFlight.set(key, shared);
        return shared.result;
    }

    async #join(
        shared: SharedRequest,
        options: Record<string, any>,
        rpcPolicy?: ExecutePolicy
    ): Promise<ExecuteResult> {
        if (!rpcPolicy) {
            shared.serverJoined = true;
        }
        const result = await shared.result;
        if (shared.trace.policyRefused) {
            // Refused by the starter's policy, not answered: this caller's own may allow it.
            return this.#execute(options, rpcPolicy);
        }
        // A joining client is held to where its own request may go, redirects included.
        for (const hop of shared.trace.hops) {
            const hopRefusal = rpcPolicy?.checkUrl(hop);
            if (hopRefusal) {
                return { Item1: -1, Item2: hopRefusal };
            }
        }
        return result;
    }

    async #execute(
        options: Record<string, any>,
        rpcPolicy?: ExecutePolicy,
        shared?: SharedRequest
    ): Promise<ExecuteResult> {
        try {
            const upload = UPLOAD_FLAGS.find((flag) => options?.[flag]);
            if (upload) {
                // Deliberate: better a clear error than a subtly wrong body.
                return {
                    Item1: -1,
                    Item2: `${upload} is not supported by the headless server yet`
                };
            }
            const { result, finalUrl, stayedOnOrigin, sessionNotSent, sessionChanged } = await this.#send(
                options,
                rpcPolicy,
                shared
            );
            if (!sessionNotSent) {
                this.#noteSessionUser(options, result, finalUrl, sessionChanged);
            }
            const apiOrigin = vrchatApiOrigin();
            const trusted = stayedOnOrigin && apiOrigin !== null && URL.parse(finalUrl)?.origin === apiOrigin;
            return this.#observe(options, result, {
                finalUrl,
                trusted,
                stayedOnOrigin,
                serverApplies: () => shared?.serverJoined === true
            });
        } catch (err) {
            // Mirrors the catch-all at Dotnet/WebApi.cs:499.
            return { Item1: -1, Item2: describeFetchError(err) };
        }
    }

    /**
     * Remembers whose session the jar holds from a `GET auth/user` that
     * answered with a user id.
     */
    #noteSessionUser(options: Record<string, any>, result: ExecuteResult, finalUrl: string, sessionChanged: boolean) {
        const origin = URL.parse(finalUrl)?.origin;
        if (!origin || !isAuthUserGet({ ...options, url: finalUrl })) {
            return;
        }
        if (result.Item1 === 401) {
            // The session ended at VRChat: a saved-account click must not
            // send its dead cookie as if it were still that account's.
            this.#sessionUser = null;
            return;
        }
        if (result.Item1 !== 200) {
            return;
        }
        try {
            const id = JSON.parse(result.Item2)?.id;
            if (typeof id === 'string' && id) {
                this.#sessionUser = { origin, id };
                const previous = this.#lastSignedInUser;
                const switched =
                    sessionChanged && previous !== null && (previous.origin !== origin || previous.id !== id);
                this.#lastSignedInUser = { origin, id };
                if (currentCaller() !== SERVER_CALLER) {
                    const user: SessionUser = switched ? { origin, id, switched: true } : { origin, id };
                    for (const listener of clientSignInListeners) {
                        listener(user);
                    }
                }
            }
        } catch {
            // not a user
        }
    }

    /**
     * The Electron-path entry point. Unused while `LINUX` is false, but kept so
     * the contract is complete and flipping the flag cannot break the server.
     */
    async ExecuteJson(requestJson: string): Promise<string> {
        const { Item1, Item2 } = await this.Execute(JSON.parse(requestJson));
        return JSON.stringify({ status: Item1, message: Item2 });
    }

    /**
     * @returns Base64 cookie blob, in Dotnet/WebApi.cs's format
     */
    GetCookies(): string {
        return this.#cookies.serialize();
    }

    SetCookies(blob: string) {
        this.#cookies.deserialize(blob);
        // Not awaited, as WebApi.cs does not wait for the write; a failed save logs itself.
        void this.#cookies.save();
        this.#sessionUser = null;
    }

    ClearCookies() {
        void this.#cookies.clear();
        this.#sessionUser = null;
    }

    /**
     * Api.avtrdb.com requires every client to identify itself with app name,
     * version and contact details (https://avtrdb.com/faq#06_public_use) and
     * blocks the bare `VRCX <version>` agent, which carries no contact. The
     * headless server is its own client, so it identifies as such there, using
     * `AVTRDB_CONTACT` (email/Discord/URL). Without a real value (unset, empty
     * or an example.com placeholder) the request is not sent at all: it would
     * only be blocked, and an unreachable contact is exactly what they ban
     * for. Other hosts, VRChat included, keep the stock VRCX agent.
     *
     * @returns `null` means "do not send this request"
     */
    #userAgentFor(url: unknown): string | null {
        try {
            const host = new URL(asText(url)).hostname;
            if (host === 'avtrdb.com' || host.endsWith('.avtrdb.com')) {
                const version = this.#userAgent.replace(/^VRCX (Nightly )?/, '');
                const contact = (process.env.AVTRDB_CONTACT ?? '').trim();
                if (!contact || /example\.(com|org|net)/i.test(contact)) {
                    return null;
                }
                return `VRCX-Headless/${version} (${contact})`;
            }
        } catch {
            // malformed URL: fetch will report it
        }
        return this.#userAgent;
    }

    async #send(options: Record<string, any>, rpcPolicy?: ExecutePolicy, shared?: SharedRequest): Promise<SendOutcome> {
        const refused = (result: ExecuteResult): SendOutcome => ({
            result,
            finalUrl: String(options.url),
            stayedOnOrigin: false,
            sessionNotSent: true,
            sessionChanged: false
        });
        const method = String(options.method ?? 'GET').toUpperCase();
        const headers = parseHeaders(options.headers);

        const userAgent = this.#userAgentFor(options.url);
        if (userAgent === null) {
            return refused({
                Item1: -1,
                Item2: 'Avatar database lookups are disabled: api.avtrdb.com requires a contact in the User-Agent. Set AVTRDB_CONTACT on the server (email, Discord or URL).'
            });
        }

        const outgoing: Record<string, string> = { 'User-Agent': userAgent };
        let contentType = null;
        for (const [key, value] of Object.entries(headers)) {
            if (value === undefined || value === null) {
                continue;
            }
            // The jar is the only source of cookies; upstream never sends its own.
            if (rpcPolicy && key.toLowerCase() === 'cookie') {
                continue;
            }
            // Dotnet/WebApi.cs:445 — Content-Type belongs on the body, not the
            // request headers.
            if (key.toLowerCase() === 'content-type') {
                contentType = String(value);
                continue;
            }
            outgoing[key] = String(value);
        }

        let body;
        if (method !== 'GET' && method !== 'HEAD' && options.body !== undefined) {
            body = String(options.body);
            outgoing['Content-Type'] = contentType ?? 'text/plain;charset=utf-8';
        }

        let url = String(options.url);
        let redirects = 0;

        // The origin a substituted password may be sent to; other hops go without it.
        let savedPasswordOrigin: string | null = null;
        let authorizationKey: string | null = null;
        // The jar keeps whatever session the login's answer sets, as it does
        // for the server's own login: a client's login switches the account.
        let omittedCookies: string[] = [];
        if (rpcPolicy) {
            authorizationKey = Object.keys(outgoing).find((key) => key.toLowerCase() === 'authorization') ?? null;
            const username = authorizationKey ? placeholderLoginUser(outgoing[authorizationKey]) : null;
            if (username !== null) {
                const origin = URL.parse(url)?.origin ?? null;
                const saved = origin ? await rpcPolicy.substitutePassword(username, origin) : null;
                if (!saved) {
                    return refused({ Item1: -1, Item2: NO_SAVED_PASSWORD });
                }
                outgoing[authorizationKey] =
                    `Basic ${btoa(`${encodeURIComponent(username)}:${encodeURIComponent(saved.password)}`)}`;
                savedPasswordOrigin = origin;
                const sameAccount =
                    saved.userId !== null &&
                    this.#sessionUser?.origin === origin &&
                    this.#sessionUser.id === saved.userId;
                if (!sameAccount) {
                    omittedCookies = SWITCH_LOGIN_OMITTED_COOKIES;
                }
            } else if (typedPasswordLogin(options, headers)) {
                omittedCookies = PASSWORD_LOGIN_OMITTED_COOKIES;
            }
        }
        let sessionNotSent = omittedCookies.includes('auth');
        let sessionChanged = false;

        const apiOrigin = vrchatApiOrigin();
        let stayedOnOrigin = true;
        // Every caller of a shared request waits on it: none may wait for ever.
        // A client's request is bounded too, so it cannot hold a server connection open for ever.
        const signal = shared
            ? AbortSignal.timeout(SHARED_REQUEST_TIMEOUT_MS)
            : rpcPolicy
              ? AbortSignal.timeout(CLIENT_REQUEST_TIMEOUT_MS)
              : undefined;
        // Bounded when a client asked: a shared request started by one serves its joiners the same way.
        const maxBytes = rpcPolicy ? MAX_CLIENT_RESPONSE_BYTES : Number.POSITIVE_INFINITY;

        for (;;) {
            shared?.trace.hops.push(url);
            // Every hop, so a redirect cannot take a client's request where its first URL may not go.
            const refusal = rpcPolicy?.checkUrl(url);
            if (refusal) {
                if (shared) {
                    shared.trace.policyRefused = true;
                }
                return refused({ Item1: -1, Item2: refusal });
            }
            // Once a hop leaves the origin, a redirect back cannot vouch for
            // what the other host chose to send there.
            stayedOnOrigin &&= apiOrigin !== null && URL.parse(url)?.origin === apiOrigin;
            const cookieHeader = this.#cookies.headerFor(url, omittedCookies);
            const requestHeaders = { ...outgoing };
            if (savedPasswordOrigin && URL.parse(url)?.origin !== savedPasswordOrigin) {
                delete requestHeaders[authorizationKey];
            }
            if (cookieHeader) {
                requestHeaders.Cookie = cookieHeader;
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- redirects are followed one hop at a time
            const response = await fetch(url, {
                method,
                headers: requestHeaders,
                body,
                // Redirects are followed by hand so the cookie jar is applied on
                // every hop, which is what CookieContainer does natively.
                redirect: 'manual',
                signal
            });

            const setCookie = response.headers.getSetCookie?.() ?? [];
            const authBefore = this.#cookies.valueFor(url, 'auth');
            if (setCookie.length > 0) {
                this.#cookies.store(setCookie, url);
                // A caller of its own: the save is not part of the request that set the cookie.
                void runAsSeparateCaller(() => this.#cookies.save());
            }
            if (this.#cookies.valueFor(url, 'auth') !== authBefore) {
                // A new session, perhaps waiting for a second factor: its user is known once `auth/user` names it.
                this.#sessionUser = null;
                sessionNotSent = false;
                sessionChanged = true;
            }

            const location = response.headers.get('location');
            if (location && response.status >= 300 && response.status < 400 && redirects < MAX_REDIRECTS) {
                redirects += 1;
                url = new URL(location, url).href;
                log.debug(`Following redirect to ${url}`);
                continue;
            }

            // oxlint-disable-next-line eslint/no-await-in-loop -- redirects are followed one hop at a time
            const result = await this.#readBody(response, maxBytes);
            return { result, finalUrl: url, stayedOnOrigin, sessionNotSent, sessionChanged };
        }
    }

    async #readBody(response: Response, maxBytes: number): Promise<ExecuteResult> {
        const responseContentType = response.headers.get('content-type') ?? '';
        const buffer = await readLimited(response, maxBytes);
        if (buffer === null) {
            return { Item1: -1, Item2: RESPONSE_TOO_LARGE };
        }

        if (responseContentType.includes('image/') || responseContentType.includes('application/octet-stream')) {
            // Dotnet/WebApi.cs:468 hardcodes the `image/png` prefix regardless
            // of the real type. Callers depend on that exact shape.
            return {
                Item1: response.status,
                Item2: `data:image/png;base64,${buffer.toString('base64')}`
            };
        }

        return { Item1: response.status, Item2: new TextDecoder().decode(buffer) };
    }

    /**
     * Side channels for the persistent caches (`user-cache.ts`,
     * `entity-cache.ts`) and the Discord-id table (`discord-ids.ts`), run on
     * the final result of every `Execute`. Only a response that came from the
     * VRChat API origin on every hop is `trusted`; any other host could
     * answer `users/usr_…` with a user of its own making. The caches classify
     * the URL actually fetched, not the one asked for. Fire-and-forget; never
     * affects the response. REST observation applies its own origin rule to
     * the same facts, and runs once per request sent, however many callers
     * share it.
     */
    #observe(
        options: Record<string, any>,
        result: ExecuteResult,
        {
            finalUrl,
            trusted,
            stayedOnOrigin,
            serverApplies
        }: { finalUrl: string; trusted: boolean; stayedOnOrigin: boolean; serverApplies: () => boolean }
    ): ExecuteResult {
        if (!trusted) {
            return result;
        }
        observeResponse(options, finalUrl, result, stayedOnOrigin, { serverApplies });
        const fetched = { ...options, url: finalUrl };
        // Callers of their own, so the request's caller never waits for or fails on these writes.
        runAsSeparateCaller(() => {
            recordUserFromResponse(fetched, result);
            recordEntityFromResponse(fetched, result);
            recordFromResponseBody(result.Item2);
        });
        return result;
    }
}

/**
 * Publish the shim as `window.WebApi`, where `src/services/webapi.js` looks.
 */
export function installWebApiGlobal(instance: WebApiShim) {
    globalThis.WebApi = instance;
    return instance;
}
