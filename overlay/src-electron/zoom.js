// Fork addition: page zoom for the Electron client's status bar control.
//
// The status bar's zoom field (src/components/StatusBar.vue) calls
// AppApi.GetZoom()/SetZoom(level), which on Electron reach
// Dotnet/AppApi/Electron/AppApiElectron.cs, where both are stubs (SetZoom
// does nothing, GetZoom always returns 1, shown as "110%"). .NET has no
// handle on the BrowserWindow, so main.js answers those two calls here,
// before they are forwarded to .NET. The level is Chromium's zoom level
// (0 = 100%), the same unit CefSharp used and the one main.js already
// persists as VRCX_ZoomLevel for Ctrl+wheel zoom.

const ZOOM_STORAGE_KEY = 'VRCX_ZoomLevel';
// Chromium clamps the zoom factor to 0.25x..5x (levels about -7.6..8.8).
const MIN_ZOOM_LEVEL = -7;
const MAX_ZOOM_LEVEL = 8;

function clampZoomLevel(level) {
    return Math.min(MAX_ZOOM_LEVEL, Math.max(MIN_ZOOM_LEVEL, level));
}

/**
 * Sets and persists the zoom level of a webContents.
 *
 * @param {{ setZoomLevel(level: number): void }} webContents
 * @param {{ Set(key: string, value: string): unknown }} storage
 * @param {number} level
 * @returns {number | null} The level applied, or null when it wasn't a number
 */
function applyZoomLevel(webContents, storage, level) {
    const value = Number(level);
    if (!Number.isFinite(value)) {
        return null;
    }
    const clamped = clampZoomLevel(value);
    webContents.setZoomLevel(clamped);
    storage.Set(ZOOM_STORAGE_KEY, clamped.toString());
    return clamped;
}

/**
 * Answers AppApiElectron.GetZoom/SetZoom in the main process.
 *
 * @param {{ getZoomLevel(): number; setZoomLevel(level: number): void }} webContents The caller
 * @param {{ Set(key: string, value: string): unknown }} storage
 * @param {string} className
 * @param {string} methodName
 * @param {unknown[]} args
 * @returns {{ handled: false } | { handled: true; value: unknown }}
 */
function handleZoomCall(webContents, storage, className, methodName, args) {
    if (className !== 'AppApiElectron') {
        return { handled: false };
    }
    if (methodName === 'GetZoom') {
        return { handled: true, value: webContents.getZoomLevel() };
    }
    if (methodName === 'SetZoom') {
        applyZoomLevel(webContents, storage, Array.isArray(args) ? args[0] : undefined);
        return { handled: true, value: undefined };
    }
    return { handled: false };
}

module.exports = {
    ZOOM_STORAGE_KEY,
    clampZoomLevel,
    applyZoomLevel,
    handleZoomCall
};
