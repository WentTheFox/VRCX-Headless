import { describe, expect, it } from 'vitest';

import { ZOOM_PERCENT_MAX, ZOOM_PERCENT_MIN, clampZoomPercent, percentToZoomLevel, zoomLevelToPercent } from '../zoom';

describe('zoom percent field', () => {
    it('round-trips the level the main process applies', () => {
        expect(zoomLevelToPercent(0)).toBe(100);
        expect(zoomLevelToPercent(1)).toBe(110);
        expect(percentToZoomLevel(120)).toBe(2);
        expect(zoomLevelToPercent(percentToZoomLevel(130))).toBe(130);
    });

    it('shows 100% when AppApi.GetZoom gives nothing', () => {
        // The web client's shim returns a value, but a missing one used to show NaN%
        expect(zoomLevelToPercent(undefined)).toBe(100);
        expect(zoomLevelToPercent(Number.NaN)).toBe(100);
        expect(clampZoomPercent(undefined)).toBe(100);
    });

    it('clamps to the range the main process applies (level -7..8)', () => {
        expect(clampZoomPercent(5000)).toBe(ZOOM_PERCENT_MAX);
        expect(clampZoomPercent(1)).toBe(ZOOM_PERCENT_MIN);
        expect(clampZoomPercent(119.6)).toBe(120);
        expect(percentToZoomLevel(ZOOM_PERCENT_MIN)).toBe(-7);
        expect(percentToZoomLevel(ZOOM_PERCENT_MAX)).toBe(8);
    });
});
