/**
 * Fork-owned: whether this app is a client of a VRCX server, which then acts
 * for the user (automatic replies, the old-print clean-up, the temporary
 * auto-accept list): the browser client, and the desktop client in headless
 * mode. False in the desktop's local mode, which is upstream's app, and on
 * the server itself, where both build flags are false.
 *
 * No build flag tells a headless desktop from a local one (`LINUX` is true in
 * both), so the mode is read at call time, as `client-desktop/shims/mode.ts`
 * reads it.
 *
 * @returns {boolean}
 */
export function isServerAttached() {
    if (typeof WEB !== 'undefined' && WEB === true) {
        return true;
    }
    return typeof LINUX !== 'undefined' && LINUX === true && globalThis.vrcxDesktopAgent?.mode !== 'local';
}
