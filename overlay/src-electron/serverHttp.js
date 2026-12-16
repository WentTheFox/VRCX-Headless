'use strict';
/**
 * The fork's server HTTP helpers, shared by the Electron main process
 * (`serverConnection.js`) and the headless desktop agent. Kept free of
 * Electron imports so both can load it.
 */

/**
 * Node's `fetch` (undici) collapses every network-level failure — refused
 * connection, DNS failure, timeout, a broken TLS handshake — into the same
 * unhelpful top-level `Error: fetch failed`, with the actual reason nested
 * one level down in `err.cause` (a plain error, or an `AggregateError` with
 * `.errors` when DNS resolves to multiple addresses and all of them fail).
 * Found live (2026-08-23): a user pointing the setup screen at a port
 * nothing was listening on saw only "fetch failed", with no way to tell a
 * refused connection from a typo'd hostname or a firewalled port. Every
 * `fetchJson` caller already surfaces `err.message` straight to the user
 * (the setup screen, the "Headless" status panel's add-server form, etc.),
 * so unwrapping the cause once here — rather than in each of the ~8 call
 * sites — is what actually reaches them instead of a dead end.
 *
 * @param {unknown} err
 * @returns {string}
 */
function describeFetchError(err) {
    if (!(err instanceof Error) || err.message !== 'fetch failed' || !err.cause) {
        return err instanceof Error ? err.message : String(err);
    }
    const cause = err.cause;
    const causes = Array.isArray(cause?.errors) ? cause.errors : [cause];
    const codes = new Set(causes.map((c) => c?.code).filter(Boolean));
    if (codes.has('ECONNREFUSED')) {
        return 'Connection refused — is a VRCX server actually running at that address and port?';
    }
    if (codes.has('ENOTFOUND') || codes.has('EAI_AGAIN')) {
        return 'Could not resolve that hostname — check the URL for typos.';
    }
    if (codes.has('ETIMEDOUT') || codes.has('UND_ERR_CONNECT_TIMEOUT')) {
        return 'Connection timed out — the address may be unreachable (wrong network or VPN?).';
    }
    if (codes.has('ECONNRESET')) {
        return 'Connection was reset by the server.';
    }
    if (
        codes.has('DEPTH_ZERO_SELF_SIGNED_CERT') ||
        codes.has('SELF_SIGNED_CERT_IN_CHAIN') ||
        codes.has('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
    ) {
        return "The server's certificate is self-signed and not yet trusted here — import its CA certificate below.";
    }
    if (codes.has('CERT_HAS_EXPIRED')) {
        return "The server's TLS certificate has expired.";
    }
    const detail = causes
        .map((c) => c?.message)
        .filter(Boolean)
        .join('; ');
    return detail || err.message;
}

/**
 * @param {string} url
 * @param {import('node:https').RequestOptions & { body?: string }} options
 * @returns {Promise<{ status: number; body: any }>}
 */
async function fetchJson(url, options) {
    let response;
    try {
        response = await fetch(url, options);
    } catch (err) {
        throw new Error(describeFetchError(err), { cause: err });
    }
    let body = null;
    try {
        body = await response.json();
    } catch {
        // A non-JSON or empty response (e.g. a proxy's own error page)
        // leaves body as null; callers treat that as "no usable body"
        // rather than throwing.
    }
    return { status: response.status, body };
}

/** Network failures that mean the request never reached the server, so it was not run. */
const REFUSED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/**
 * @param {unknown} err A `fetch` failure
 * @returns {'refused' | 'unknown'}
 */
function classifyRpcFailure(err) {
    const cause = err instanceof Error ? err.cause : null;
    const causes = Array.isArray(cause?.errors) ? cause.errors : [cause];
    return causes.some((c) => REFUSED_CODES.has(c?.code)) ? 'refused' : 'unknown';
}

module.exports = { describeFetchError, fetchJson, classifyRpcFailure };
