import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const config = vi.hoisted(() => ({
    stored: /** @type {Record<string, unknown>} */ ({}),
    setInt: vi.fn()
}));

vi.mock('../../../services/config', () => ({
    default: {
        getInt: vi.fn(async (key, defaultValue) => config.stored[key] ?? defaultValue),
        setInt: config.setInt
    }
}));

import { clampTempAutoAcceptHours, useTempAutoAcceptSettingsStore } from '../tempAutoAccept';

describe('the temporary auto-accept hours setting', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        config.stored = {};
        config.setInt.mockClear();
    });

    test('keeps whole hours from 1 to 72, and 12 for anything else', () => {
        expect(clampTempAutoAcceptHours(0)).toBe(1);
        expect(clampTempAutoAcceptHours(100)).toBe(72);
        expect(clampTempAutoAcceptHours('6')).toBe(6);
        expect(clampTempAutoAcceptHours(2.7)).toBe(2);
        expect(clampTempAutoAcceptHours('soon')).toBe(12);
    });

    test('reads the stored hours, 12 by default', async () => {
        const store = useTempAutoAcceptSettingsStore();
        await store.initTempAutoAcceptSettings();
        expect(store.hours).toBe(12);
        config.stored.VRCXHeadless_tempAutoAcceptHours = 200;
        await store.initTempAutoAcceptSettings();
        expect(store.hours).toBe(72);
    });

    test('stores a change within the range', async () => {
        const store = useTempAutoAcceptSettingsStore();
        await store.initTempAutoAcceptSettings();
        await store.setTempAutoAcceptHours(0);
        expect(store.hours).toBe(1);
        expect(config.setInt).toHaveBeenCalledWith('VRCXHeadless_tempAutoAcceptHours', 1);
    });
});
