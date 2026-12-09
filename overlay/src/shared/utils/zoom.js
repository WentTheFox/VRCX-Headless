/**
 * The status bar's and Settings' zoom field use the percent unit this fork
 * inherited from the CefSharp client: `percent = (level + 10) * 10`, where
 * `level` is Chromium's zoom level (0 = 100%). The Electron main process
 * stores and applies that level (`src-electron/zoom.js`) and keeps it inside
 * -7..8, so the page zoom factor stays within Chromium's 0.25x-5x. These
 * constants are that range in the field's own unit.
 *
 * Fork-owned (VRCX-Headless); see `patches/other-features/electron-zoom.patch`.
 */
export const ZOOM_PERCENT_MIN = 30;
export const ZOOM_PERCENT_MAX = 180;

/**
 * @param {unknown} level
 * @returns {number} The percent shown in the field; 100% when there is no level
 */
export function zoomLevelToPercent(level) {
    const value = Number(level);
    if (!Number.isFinite(value)) {
        return 100;
    }
    return Math.round((value + 10) * 10);
}

/**
 * @param {number} percent
 * @returns {number} The Chromium zoom level to send to `AppApi.SetZoom`
 */
export function percentToZoomLevel(percent) {
    return percent / 10 - 10;
}

/**
 * @param {unknown} percent
 * @returns {number} A whole percent the main process can apply as-is
 */
export function clampZoomPercent(percent) {
    const value = Number(percent);
    if (!Number.isFinite(value)) {
        return 100;
    }
    return Math.min(ZOOM_PERCENT_MAX, Math.max(ZOOM_PERCENT_MIN, Math.round(value)));
}
