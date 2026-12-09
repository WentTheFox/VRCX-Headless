/**
 * Which way this desktop install runs (main process). Opt-in headless mode
 * keeps upstream's desktop app as the default:
 *
 * - `local`: VRCX.sqlite3 and the VRChat session live on this machine, in the .NET `SQLite`/`WebApi` upstream's `main.js`
 *   initialises. No server.
 * - `headless`: a headless server owns both and this client relays to it (`serverConnection.js`).
 *
 * The mode is `VRCX_DesktopMode` in VRCX.json. An install without the key keeps
 * what it was: headless if it has a server on record, otherwise local. The
 * renderer gets it as `--vrcx-mode=` (see `rendererArguments`) and cannot
 * change it; changing it relaunches the app.
 */

const MODE_KEY = 'VRCX_DesktopMode';

/** @typedef {'local' | 'headless'} DesktopMode */

/**
 * @param {{ Get(key: string): string }} storage VRCXStorage
 * @returns {DesktopMode}
 */
function getDesktopMode(storage) {
    const stored = storage.Get(MODE_KEY);
    if (stored === 'local' || stored === 'headless') {
        return stored;
    }
    if (storage.Get('VRCX_ServerUrl')) {
        return 'headless';
    }
    try {
        const servers = JSON.parse(storage.Get('VRCX_Servers') || '[]');
        if (Array.isArray(servers) && servers.length > 0) {
            return 'headless';
        }
    } catch {
        // A corrupt list is no server on record.
    }
    return 'local';
}

/**
 * @param {{ Set(key: string, value: string): void; Save(): void }} storage VRCXStorage
 * @param {DesktopMode} mode
 */
function setDesktopMode(storage, mode) {
    storage.Set(MODE_KEY, mode);
    storage.Save();
}

/**
 * Upstream's own startup, in local mode: open the database and the VRChat
 * session. The fork's `main.js` hook calls this where upstream called the two
 * `Init()`s.
 *
 * @param {{ getDotNetObject(name: string): { Init(): void } }} interopApi
 * @param {{ Get(key: string): string }} storage
 */
function initLocalNative(interopApi, storage) {
    if (getDesktopMode(storage) !== 'local') {
        return;
    }
    interopApi.getDotNetObject('SQLite').Init();
    interopApi.getDotNetObject('WebApi').Init();
}

/**
 * What `createWindow` waits for before loading the app: nothing in local mode,
 * the default server's session in headless mode.
 *
 * @param {{ connectDefaultServer(): Promise<boolean> }} serverConnection
 * @param {{ Get(key: string): string }} storage
 * @returns {Promise<boolean>}
 */
function connectForMode(serverConnection, storage) {
    if (getDesktopMode(storage) === 'local') {
        return Promise.resolve(true);
    }
    return serverConnection.connectDefaultServer();
}

/**
 * `webPreferences.additionalArguments`, read by the preload.
 *
 * @param {{ Get(key: string): string }} storage
 * @returns {string[]}
 */
function rendererArguments(storage) {
    return [`--vrcx-mode=${getDesktopMode(storage)}`];
}

module.exports = {
    MODE_KEY,
    getDesktopMode,
    setDesktopMode,
    initLocalNative,
    connectForMode,
    rendererArguments
};
