/**
 * Upstream's pipeline-token request (`GET <endpoint>/auth`, before it opens
 * its socket), which both clients answer themselves: their socket is the
 * sync link's stand-in, so the token is not used, and answering without a
 * request lets upstream open it even while the server cannot be reached.
 */
import { AppDebug } from '../../vrcx-patched/src/services/appConfig.js';

export const LOCAL_AUTH_REPLY = { Item1: 200, Item2: '{"ok":true,"token":"headless"}' } as const;

/** A URL's origin and path, without a trailing slash, or null when it is not a URL. */
function originAndPath(url: string): string | null {
    try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
        return null;
    }
}

/** Whether a request is upstream's pipeline-token request: a `GET` of the API endpoint's own `/auth`. */
export function isPipelineTokenRequest(options: { url?: unknown; method?: unknown } | null | undefined): boolean {
    const method = typeof options?.method === 'string' ? options.method : 'GET';
    if (typeof options?.url !== 'string' || method.toUpperCase() !== 'GET') {
        return false;
    }
    const target = originAndPath(options.url);
    return target !== null && target === originAndPath(`${AppDebug.endpointDomain}/auth`);
}
