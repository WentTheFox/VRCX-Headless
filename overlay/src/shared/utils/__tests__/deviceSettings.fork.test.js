import { beforeEach, describe, expect, it } from 'vitest';
import { ref } from 'vue';

import { createDeviceSetting, DEVICE_OVERRIDES_KEY, parseDeviceOverrides } from '../deviceSettings.js';

const KEY = 'VRCX_StartAtWindowsStartup';

describe('parseDeviceOverrides', () => {
    it('reads valid overrides', () => {
        expect(parseDeviceOverrides(JSON.stringify({ [KEY]: true }))).toEqual({ [KEY]: true });
    });

    it('ignores renamed keys and values of the wrong type', () => {
        expect(parseDeviceOverrides(JSON.stringify({ OLD_NAME: true, [KEY]: 'yes' }))).toEqual({});
    });

    it.each(['', 'not json', '[]', 'null', '3', undefined])('gives none for %s', (raw) => {
        expect(parseDeviceOverrides(raw)).toEqual({});
    });
});

describe('createDeviceSetting', () => {
    let store;
    beforeEach(() => {
        store = new Map();
        globalThis.VRCXStorage = {
            Get: async (key) => store.get(key) ?? '',
            Set: async (key, value) => void store.set(key, value)
        };
    });

    it('follows the synced value until overridden', async () => {
        const synced = ref(false);
        const setting = createDeviceSetting(KEY, synced);
        await setting.load();
        expect(setting.effective.value).toBe(false);
        synced.value = true;
        expect(setting.effective.value).toBe(true);
        await setting.setOverride(false);
        expect(setting.isOverridden.value).toBe(true);
        expect(setting.effective.value).toBe(false);
        expect(synced.value).toBe(true);
    });

    it('keeps the override across loads and drops it when cleared', async () => {
        await createDeviceSetting(KEY, ref(false)).setOverride(true);
        const again = createDeviceSetting(KEY, ref(false));
        await again.load();
        expect(again.effective.value).toBe(true);
        await again.clearOverride();
        expect(JSON.parse(store.get(DEVICE_OVERRIDES_KEY))).toEqual({});
        expect(again.effective.value).toBe(false);
    });

    it('falls back to the synced value when the stored entry is stale', async () => {
        store.set(DEVICE_OVERRIDES_KEY, JSON.stringify({ [KEY]: 'on' }));
        const setting = createDeviceSetting(KEY, ref(true));
        await setting.load();
        expect(setting.isOverridden.value).toBe(false);
        expect(setting.effective.value).toBe(true);
    });

    it('refuses a key that is not overridable and a value of the wrong type', async () => {
        expect(() => createDeviceSetting('VRCX_other', ref(1))).toThrow();
        const setting = createDeviceSetting(KEY, ref(false));
        await setting.setOverride('yes');
        expect(setting.isOverridden.value).toBe(false);
    });
});
