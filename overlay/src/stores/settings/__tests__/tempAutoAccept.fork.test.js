import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const config = vi.hoisted(() => ({
    stored: /** @type {Record<string, unknown>} */ ({}),
    setInt: vi.fn(async (key, value) => {
        config.stored[key] = value;
    })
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
        vi.spyOn(console, 'error').mockImplementation(() => {});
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

    // A write the server refuses, or that fails, stored nothing: the dialog must show the hours the server still
    // holds, not the ones the person picked. Passing proves the stored value is read back after a failed write.
    test('shows the stored hours again when a change is not stored', async () => {
        const store = useTempAutoAcceptSettingsStore();
        config.stored.VRCXHeadless_tempAutoAcceptHours = 6;
        await store.initTempAutoAcceptSettings();
        config.setInt.mockRejectedValueOnce(new Error('refused'));
        await store.setTempAutoAcceptHours(24);
        expect(store.hours).toBe(6);
    });

    // Two quick edits; the first fails while the second is still being written, so the server still holds the old
    // hours. Passing proves the read-back after the failure does not replace the newer edit on screen.
    test('keeps a newer edit when an earlier one fails', async () => {
        const store = useTempAutoAcceptSettingsStore();
        config.stored.VRCXHeadless_tempAutoAcceptHours = 6;
        await store.initTempAutoAcceptSettings();
        let fail = () => {};
        let finish = () => {};
        config.setInt
            .mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        fail = () => reject(new Error('refused'));
                    })
            )
            .mockImplementationOnce(
                (key, value) =>
                    new Promise((resolve) => {
                        finish = () => {
                            config.stored[key] = value;
                            resolve();
                        };
                    })
            );
        const first = store.setTempAutoAcceptHours(24);
        const second = store.setTempAutoAcceptHours(48);
        fail();
        await first;
        expect(store.hours).toBe(48);
        finish();
        await second;
        expect(store.hours).toBe(48);
    });
});
