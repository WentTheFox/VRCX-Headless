'use strict';
/**
 * The desktop's device-channel transport, shared by the Electron main
 * process (`serverConnection.js`) and the headless desktop agent: the outbox
 * files under VRCX's data folder, and the `/api/device/*` requests made with
 * this desktop's bearer token. Kept free of Electron imports so both can
 * load it.
 *
 * The preload exposes these methods on `window.vrcxDesktopAgent`, and the
 * agent also calls them directly from its own process.
 */
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createOutboxFiles, serverKey, vrcxDataPath } = require('./deviceOutbox');
const { describeFetchError, classifyRpcFailure } = require('./serverHttp');

/** A batch of 500 events may wait on the server's storage retries, so allow it time. */
const DEVICE_TIMEOUT_MS = 60_000;

/**
 * @param {NodeJS.Platform} [platform]
 * @returns {'windows' | 'linux' | 'macos'}
 */
function devicePlatform(platform = process.platform) {
    if (platform === 'win32') {
        return 'windows';
    }
    return platform === 'darwin' ? 'macos' : 'linux';
}

/**
 * @param {{
 *     getServer: () => { url: string | null; token: string | null } | null;
 *     setReachable?: (reachable: boolean) => void;
 *     fetch?: typeof fetch;
 *     fs?: typeof import('node:fs/promises');
 *     platform?: () => NodeJS.Platform;
 *     hostname?: () => string;
 *     dataPath?: () => string;
 *     timeoutMs?: number;
 * }} options
 */
function createDesktopDeviceAgent({
    getServer,
    setReachable = () => {},
    fetch: fetchImpl = (...args) => globalThis.fetch(...args),
    fs = fsPromises,
    platform = () => process.platform,
    hostname = () => os.hostname(),
    dataPath = () => vrcxDataPath(),
    timeoutMs = DEVICE_TIMEOUT_MS
}) {
    /** @type {ReturnType<typeof createOutboxFiles> | null} */
    let outboxFiles = null;

    /** The outbox files live under VRCX's data folder, never the Electron profile, which Linux keeps in a cache folder. */
    function getOutboxFiles() {
        outboxFiles ??= createOutboxFiles({ root: path.join(dataPath(), 'device-outbox'), fs });
        return outboxFiles;
    }

    /**
     * The active server's outbox key; a caller may write only there, so a
     * page left over from before a server switch cannot touch the new one's.
     *
     * @param {unknown} key
     * @returns {string}
     */
    function activeOutboxKey(key) {
        const server = getServer();
        if (!server?.url || key !== serverKey(server.url)) {
            throw new Error("Not the active server's outbox");
        }
        return key;
    }

    async function outboxRead() {
        const server = getServer();
        if (!server?.url) {
            throw new Error('Not connected to a server');
        }
        const key = serverKey(server.url);
        return { key, ...(await getOutboxFiles().read(key)) };
    }

    function outboxAppend(key, record, durable) {
        return getOutboxFiles().append(activeOutboxKey(key), record, durable === true);
    }

    function outboxTrim(key, seqs) {
        return getOutboxFiles().trim(activeOutboxKey(key), seqs);
    }

    /**
     * Posts to one of the server's `/api/device/*` routes with the bearer
     * token, which those routes require: they refuse a cookie session, and
     * this process never sends one. Answers `{ httpStatus, body, retryAfter }`,
     * or `{ transportError, error }` when no reply came.
     *
     * @param {string} route
     * @param {unknown} body
     */
    async function postDevice(route, body) {
        const server = getServer();
        if (!server?.url || !server.token) {
            return { transportError: 'refused', error: 'Not connected to a server' };
        }
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
            return { transportError: 'refused', error: 'A device request body must be an object' };
        }
        try {
            const response = await fetchImpl(`${server.url}/api/device/${route}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(timeoutMs)
            });
            setReachable(true);
            let reply = null;
            try {
                reply = await response.json();
            } catch {
                // Not JSON: the status says enough.
            }
            const retryAfter = Number(response.headers.get('retry-after'));
            return {
                httpStatus: response.status,
                body: reply,
                retryAfter: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null
            };
        } catch (err) {
            setReachable(false);
            return { transportError: classifyRpcFailure(err), error: describeFetchError(err) };
        }
    }

    // The main process names the device: the renderer cannot read the host name.
    function deviceHello(body) {
        return postDevice(
            'hello',
            typeof body === 'object' && body !== null
                ? { ...body, name: hostname().slice(0, 64), platform: devicePlatform(platform()) }
                : body
        );
    }

    return {
        outboxRead,
        outboxAppend,
        outboxTrim,
        deviceHello,
        deviceEvents: (body) => postDevice('events', body),
        releaseSeat: (body) => postDevice('release-seat', body),
        forgetDevice: (body) => postDevice('forget', body)
    };
}

module.exports = { createDesktopDeviceAgent, devicePlatform, DEVICE_TIMEOUT_MS };
