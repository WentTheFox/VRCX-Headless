import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

// src-electron/zoom.js is CommonJS, loaded by the Electron main process
const require = createRequire(import.meta.url);
const {
    ZOOM_STORAGE_KEY,
    clampZoomLevel,
    applyZoomLevel,
    handleZoomCall
} = require('../../vrcx-patched/src-electron/zoom.js');

function fakeWebContents(level = 0) {
    return {
        level,
        getZoomLevel() {
            return this.level;
        },
        setZoomLevel(value) {
            this.level = value;
        }
    };
}

function fakeStorage() {
    const values = new Map();
    return {
        values,
        Set(key, value) {
            values.set(key, value);
        }
    };
}

describe('clampZoomLevel', () => {
    it('keeps levels inside Chromium zoom range', () => {
        expect(clampZoomLevel(2)).toBe(2);
        expect(clampZoomLevel(90)).toBe(8);
        expect(clampZoomLevel(-20)).toBe(-7);
    });
});

describe('applyZoomLevel', () => {
    it('sets and persists the level', () => {
        const contents = fakeWebContents();
        const storage = fakeStorage();
        expect(applyZoomLevel(contents, storage, 2)).toBe(2);
        expect(contents.level).toBe(2);
        expect(storage.values.get(ZOOM_STORAGE_KEY)).toBe('2');
    });

    it('ignores a value that is not a number', () => {
        const contents = fakeWebContents(1);
        const storage = fakeStorage();
        expect(applyZoomLevel(contents, storage, 'abc')).toBeNull();
        expect(contents.level).toBe(1);
        expect(storage.values.size).toBe(0);
    });
});

describe('handleZoomCall', () => {
    it('answers GetZoom with the real zoom level instead of the .NET stub', () => {
        const contents = fakeWebContents(-1);
        expect(handleZoomCall(contents, fakeStorage(), 'AppApiElectron', 'GetZoom', [])).toEqual({
            handled: true,
            value: -1
        });
    });

    it('applies SetZoom from the status bar (120% is level 2)', () => {
        const contents = fakeWebContents();
        const storage = fakeStorage();
        const result = handleZoomCall(contents, storage, 'AppApiElectron', 'SetZoom', [120 / 10 - 10]);
        expect(result.handled).toBe(true);
        expect(contents.level).toBe(2);
        expect(storage.values.get(ZOOM_STORAGE_KEY)).toBe('2');
    });

    it('leaves other methods and classes to .NET', () => {
        const contents = fakeWebContents();
        expect(handleZoomCall(contents, fakeStorage(), 'AppApiElectron', 'GetVersion', [])).toEqual({
            handled: false
        });
        expect(handleZoomCall(contents, fakeStorage(), 'AppApiVrElectron', 'GetZoom', [])).toEqual({
            handled: false
        });
    });
});
