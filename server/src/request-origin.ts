/**
 * Refuses a browser's cookie-authenticated request that another site could
 * have made. The session cookie is `SameSite=Strict`, so a browser does not
 * send it across sites; this is the second layer, for a browser that gets
 * that wrong or a same-site page on another port or subdomain.
 *
 * Only requests that carry the session cookie and no bearer token are
 * checked: a page on another origin cannot add an `Authorization` header
 * without a CORS preflight the server never answers, and the desktop client
 * authenticates with that header.
 */
import type http from 'node:http';

import { readSessionCookie } from './http-auth.ts';

export type OriginContext = {
    /** Whether the browser's connection is HTTPS (directly or at the proxy). */
    secure: boolean;
    /** Whether `X-Forwarded-*` headers from a reverse proxy are believed. */
    trustProxy: boolean;
    /** The origin browsers use to reach this server, when the operator sets it. */
    publicOrigin?: string | null;
};

/**
 * Reads `VRCX_PUBLIC_ORIGIN`, normalised to an origin.
 *
 * @throws When it is set but not an http or https URL, so `serve` stops at start rather than refusing every browser
 */
export function publicOriginFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
    const raw = env.VRCX_PUBLIC_ORIGIN?.trim();
    if (!raw) {
        return null;
    }
    const parsed = URL.parse(raw);
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        throw new Error(
            `VRCX_PUBLIC_ORIGIN must be the URL browsers use to reach this server, e.g. https://vrcx.example.org (got "${raw}")`
        );
    }
    return parsed.origin;
}

function firstHeader(value: string | string[] | undefined): string | undefined {
    const single = Array.isArray(value) ? value[0] : value;
    // A chain of proxies appends to the list; the first entry is the client's.
    return single?.split(',')[0].trim() || undefined;
}

/** The origin for a scheme and a `Host` value, default port dropped; null for a value that is not just a host. */
function originOf(scheme: string, host: string): string | null {
    if (/[/\\@?#\s]/.test(host)) {
        return null;
    }
    return URL.parse(`${scheme}://${host}`)?.origin ?? null;
}

/**
 * The origin a legitimate page of this server has:
 *
 * 1. `publicOrigin` (`VRCX_PUBLIC_ORIGIN`) when set;
 * 2. Under `trustProxy`, `X-Forwarded-Proto` and `X-Forwarded-Host` when both are present;
 * 3. Otherwise the request's own scheme and `Host`.
 *
 * @returns Null when the request gives no usable host
 */
export function expectedOrigin(req: http.IncomingMessage, { secure, trustProxy, publicOrigin }: OriginContext) {
    if (publicOrigin) {
        return publicOrigin;
    }
    if (trustProxy) {
        const proto = firstHeader(req.headers['x-forwarded-proto'])?.toLowerCase();
        const host = firstHeader(req.headers['x-forwarded-host']);
        if ((proto === 'http' || proto === 'https') && host) {
            return originOf(proto, host);
        }
    }
    const host = req.headers.host;
    return host ? originOf(secure ? 'https' : 'http', host) : null;
}

function hasBearerToken(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    return typeof header === 'string' && header.startsWith('Bearer ');
}

function isUpgrade(req: http.IncomingMessage): boolean {
    return req.headers.upgrade !== undefined;
}

function hasBody(req: http.IncomingMessage): boolean {
    return Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined;
}

function isJson(contentType: string | undefined): boolean {
    return contentType?.split(';')[0].trim().toLowerCase() === 'application/json';
}

/**
 * Applies to a request that carries the session cookie and no bearer token,
 * and is not a `GET` or `HEAD`, or is a WebSocket upgrade. Such a request
 * needs `Sec-Fetch-Site: same-origin` when the browser sends that header,
 * otherwise an `Origin` equal to {@link expectedOrigin}, and a body sent as
 * `application/json`.
 *
 * `Sec-Fetch-Site` wins when present because the browser computes it itself
 * from the page and the URL it fetched, so it stays right behind a
 * TLS-terminating proxy that keeps `Host` but not the scheme, or a dev proxy
 * that rewrites `Host`, where {@link expectedOrigin} would guess wrong. A page
 * cannot set it. Browsers send it only to HTTPS and `localhost` origins, so
 * `Origin` is the fallback over plain HTTP elsewhere and for old browsers.
 *
 * @returns Why the request is refused, or null
 */
export function refuseCookieRequest(req: http.IncomingMessage, ctx: OriginContext): string | null {
    if (hasBearerToken(req) || readSessionCookie(req.headers.cookie) === undefined) {
        return null;
    }
    const method = (req.method ?? 'GET').toUpperCase();
    const upgrade = isUpgrade(req);
    if (!upgrade && (method === 'GET' || method === 'HEAD')) {
        return null;
    }
    const fetchSite = req.headers['sec-fetch-site'];
    const origin = req.headers.origin;
    if (typeof fetchSite === 'string') {
        if (fetchSite.trim().toLowerCase() !== 'same-origin') {
            return `Sec-Fetch-Site ${fetchSite} is not same-origin`;
        }
    } else if (typeof origin === 'string') {
        const expected = expectedOrigin(req, ctx);
        const actual = URL.parse(origin)?.origin;
        if (!expected || actual !== expected) {
            return `Origin ${origin} is not ${expected ?? 'this server'}`;
        }
    } else {
        return 'No Sec-Fetch-Site and no Origin';
    }
    if (!upgrade && hasBody(req) && !isJson(req.headers['content-type'])) {
        return `Content-Type ${req.headers['content-type'] ?? '(none)'} is not application/json`;
    }
    return null;
}
