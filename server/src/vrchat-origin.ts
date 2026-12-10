/**
 * The origin of the VRChat API the server talks to: the origin of upstream's
 * `AppDebug.endpointDomain` (`src/services/appConfig.js`), so it follows a
 * custom endpoint. Read through `window.$debug`, where appConfig publishes
 * `AppDebug`, rather than by importing it: that would pull upstream's
 * `shared/utils` closure into whatever imports this.
 */

/** Upstream's default `endpointDomain`, in effect until appConfig has loaded. */
const DEFAULT_ENDPOINT = 'https://api.vrchat.cloud/api/1';

/** @returns The origin, or null if the endpoint is not a URL */
export function vrchatApiOrigin(): string | null {
    const endpoint = (globalThis as any).$debug?.endpointDomain;
    const origin = URL.parse(typeof endpoint === 'string' && endpoint ? endpoint : DEFAULT_ENDPOINT)?.origin;
    // An opaque origin reads as the string 'null' and would match another.
    return origin && origin !== 'null' ? origin : null;
}

/**
 * The path the API's routes sit under on that origin (`/api/1` by default),
 * without a trailing slash, so a route such as `users/{id}` can be read off a
 * fetched URL.
 */
export function vrchatApiBasePath(): string {
    const endpoint = (globalThis as any).$debug?.endpointDomain;
    const url = URL.parse(typeof endpoint === 'string' && endpoint ? endpoint : DEFAULT_ENDPOINT);
    return (url?.pathname ?? '').replace(/\/+$/, '');
}
