/**
 * Optional "Sign in with <OpenID Connect provider>" in front of the same
 * session tokens `./http-auth.js` already mints, alongside (never instead of)
 * the TOTP code. Built for Pocket ID (passkey-only provider), but nothing
 * here is specific to it: any provider with discovery, PKCE and — for the
 * desktop app — the device authorization grant (RFC 8628) works.
 *
 * Off unless `VRCX_OIDC_ISSUER`, `VRCX_OIDC_CLIENT_ID` and
 * `VRCX_OIDC_REDIRECT_BASE` are all set. The provider client is a *public*
 * client (PKCE, no secret to keep), allowed for the group named by
 * `VRCX_OIDC_GROUP` — also re-checked here, from the provider's own
 * userinfo, so a client misconfigured to allow everyone doesn't let everyone
 * in. TLS to the provider is Node's own, so a private CA goes in through
 * `NODE_EXTRA_CA_CERTS`.
 *
 * Two flows, both ending in "the provider vouched for this user, in this
 * group" (userinfo fetched with the access token the provider itself just
 * issued — no ID-token parsing, nothing to forge):
 *
 * - Browser: `startWebLogin` → redirect to the provider → `finishWebLogin`
 *   at the callback. `state` is tied to the browser by a short-lived cookie
 *   (login CSRF) and to the PKCE verifier held here in memory.
 * - Desktop agent: `startDeviceLogin` / `pollDeviceLogin`. The agent never
 *   talks to the provider; the server does, so the agent needs no provider
 *   address, client ID or CA trust of its own.
 */
import crypto from 'node:crypto';

const DISCOVERY_TTL_MS = 10 * 60 * 1000;
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_LOGINS = 500;
const FETCH_TIMEOUT_MS = 15 * 1000;
const SCOPE = 'openid profile email groups';

export const OIDC_STATE_COOKIE_NAME = 'vrcx_oidc_state';

/**
 * @typedef {{
 *   issuer: string,
 *   clientId: string,
 *   redirectBase: string,
 *   group: string,
 *   name: string
 * }} OidcConfig
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {OidcConfig | null} `null` when sign-in via a provider is off.
 * @throws {Error} when it is half configured, so a typo isn't silently "off".
 */
export function loadOidcConfig(env = process.env) {
    const issuer = (env.VRCX_OIDC_ISSUER ?? '').trim().replace(/\/+$/, '');
    const clientId = (env.VRCX_OIDC_CLIENT_ID ?? '').trim();
    const redirectBase = (env.VRCX_OIDC_REDIRECT_BASE ?? '')
        .trim()
        .replace(/\/+$/, '');
    if (!issuer && !clientId && !redirectBase) {
        return null;
    }
    if (!issuer || !clientId || !redirectBase) {
        throw new Error(
            'OpenID Connect sign-in needs VRCX_OIDC_ISSUER, VRCX_OIDC_CLIENT_ID and VRCX_OIDC_REDIRECT_BASE all set (or none).'
        );
    }
    return {
        issuer,
        clientId,
        redirectBase,
        group: (env.VRCX_OIDC_GROUP ?? '').trim(),
        // Only the label on the sign-in button.
        name: (env.VRCX_OIDC_NAME ?? '').trim() || 'single sign-on'
    };
}

/** @param {OidcConfig} config */
export function webRedirectUri(config) {
    return `${config.redirectBase}/api/web/oidc/callback`;
}

const base64url = (buffer) => buffer.toString('base64url');

/**
 * @param {string} url
 * @param {RequestInit} [init]
 */
async function fetchJson(url, init = {}) {
    const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
    const text = await response.text();
    let body = null;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        // Not JSON; callers look at status and `body?.error`.
    }
    return { status: response.status, body };
}

/**
 * @param {Record<string, string>} fields
 * @returns {RequestInit}
 */
function formPost(fields) {
    return {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString()
    };
}

/** @type {Map<string, { at: number, doc: Record<string, any> }>} */
const discoveryCache = new Map();

/**
 * @param {OidcConfig} config
 * @returns {Promise<Record<string, any>>}
 */
export async function discover(config) {
    const cached = discoveryCache.get(config.issuer);
    if (cached && Date.now() - cached.at < DISCOVERY_TTL_MS) {
        return cached.doc;
    }
    const { status, body } = await fetchJson(
        `${config.issuer}/.well-known/openid-configuration`
    );
    if (status !== 200 || !body) {
        throw new Error(`OIDC discovery failed (HTTP ${status})`);
    }
    if (body.issuer !== config.issuer) {
        throw new Error(
            `OIDC issuer mismatch: configured ${config.issuer}, provider says ${body.issuer}`
        );
    }
    discoveryCache.set(config.issuer, { at: Date.now(), doc: body });
    return body;
}

/**
 * Trusts the access token the provider just issued to us over TLS, and asks
 * the provider who it belongs to.
 * @param {OidcConfig} config
 * @param {string} accessToken
 * @returns {Promise<{ username: string }>}
 */
async function identifyUser(config, accessToken) {
    const doc = await discover(config);
    const { status, body } = await fetchJson(doc.userinfo_endpoint, {
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (status !== 200 || !body?.sub) {
        throw new Error(`userinfo failed (HTTP ${status})`);
    }
    const groups = Array.isArray(body.groups) ? body.groups : [];
    const username = body.preferred_username || body.email || body.sub;
    if (config.group && !groups.includes(config.group)) {
        throw new OidcDenied(`${username} is not in the group '${config.group}'`);
    }
    return { username };
}

/** Signed in at the provider, but not allowed here. */
export class OidcDenied extends Error {}

/**
 * Logins that were started and not finished, by `state` (web) or device code
 * (desktop). In memory on purpose: losing them on a restart just means
 * clicking the button again.
 * @type {Map<string, { at: number, verifier?: string }>}
 */
const pending = new Map();

function remember(key, value) {
    const now = Date.now();
    for (const [k, v] of pending) {
        if (now - v.at > PENDING_LOGIN_TTL_MS) {
            pending.delete(k);
        }
    }
    if (pending.size >= MAX_PENDING_LOGINS) {
        pending.delete(pending.keys().next().value);
    }
    pending.set(key, { at: now, ...value });
}

/**
 * @param {OidcConfig} config
 * @returns {Promise<{ url: string, state: string }>} where to send the
 *   browser, and the `state` to bind to it with `OIDC_STATE_COOKIE_NAME`.
 */
export async function startWebLogin(config) {
    const doc = await discover(config);
    const verifier = base64url(crypto.randomBytes(32));
    const state = base64url(crypto.randomBytes(24));
    remember(state, { verifier });
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
        response_type: 'code',
        client_id: config.clientId,
        redirect_uri: webRedirectUri(config),
        scope: SCOPE,
        state,
        code_challenge: base64url(
            crypto.createHash('sha256').update(verifier).digest()
        ),
        code_challenge_method: 'S256'
    }).toString();
    return { url: url.toString(), state };
}

/**
 * @param {OidcConfig} config
 * @param {{ code: string | null, state: string | null, cookieState: string | undefined }} params
 * @returns {Promise<{ username: string }>}
 * @throws {OidcDenied | Error}
 */
export async function finishWebLogin(config, { code, state, cookieState }) {
    if (!code || !state || !cookieState || state !== cookieState) {
        throw new Error('missing or mismatched sign-in state');
    }
    const login = pending.get(state);
    pending.delete(state); // one use
    if (!login?.verifier || Date.now() - login.at > PENDING_LOGIN_TTL_MS) {
        throw new Error('sign-in expired, try again');
    }
    const doc = await discover(config);
    const { status, body } = await fetchJson(
        doc.token_endpoint,
        formPost({
            grant_type: 'authorization_code',
            code,
            redirect_uri: webRedirectUri(config),
            client_id: config.clientId,
            code_verifier: login.verifier
        })
    );
    if (status !== 200 || !body?.access_token) {
        throw new Error(
            `token exchange failed (HTTP ${status}${body?.error ? `: ${body.error}` : ''})`
        );
    }
    return identifyUser(config, body.access_token);
}

/**
 * @param {OidcConfig} config
 */
export async function startDeviceLogin(config) {
    const doc = await discover(config);
    if (!doc.device_authorization_endpoint) {
        throw new Error('the provider does not offer device login');
    }
    const { status, body } = await fetchJson(
        doc.device_authorization_endpoint,
        formPost({ client_id: config.clientId, scope: SCOPE })
    );
    if (status !== 200 || !body?.device_code) {
        throw new Error(`device login refused (HTTP ${status})`);
    }
    remember(body.device_code, {});
    return {
        deviceCode: body.device_code,
        userCode: body.user_code,
        verificationUri: body.verification_uri,
        verificationUriComplete: body.verification_uri_complete ?? null,
        interval: Number(body.interval) || 5,
        expiresIn: Number(body.expires_in) || 300
    };
}

/**
 * @param {OidcConfig} config
 * @param {string} deviceCode one handed out by `startDeviceLogin`
 * @returns {Promise<{ status: 'pending' | 'slow_down' } | { status: 'ok', username: string }>}
 * @throws {OidcDenied | Error} refused, expired or unknown
 */
export async function pollDeviceLogin(config, deviceCode) {
    // Only codes this server handed out: it isn't an open relay to the provider.
    if (!pending.has(deviceCode)) {
        throw new Error('unknown or expired device code, start again');
    }
    const doc = await discover(config);
    const { status, body } = await fetchJson(
        doc.token_endpoint,
        formPost({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: deviceCode,
            client_id: config.clientId
        })
    );
    if (status === 200 && body?.access_token) {
        pending.delete(deviceCode);
        return { status: 'ok', ...(await identifyUser(config, body.access_token)) };
    }
    const error = body?.error;
    if (error === 'authorization_pending') {
        return { status: 'pending' };
    }
    if (error === 'slow_down') {
        return { status: 'slow_down' };
    }
    pending.delete(deviceCode);
    throw new Error(
        error === 'access_denied'
            ? 'sign-in was refused'
            : error === 'expired_token'
              ? 'the sign-in link expired'
              : `device login failed (HTTP ${status}${error ? `: ${error}` : ''})`
    );
}

/** For tests. */
export function resetOidcState() {
    pending.clear();
    discoveryCache.clear();
}
