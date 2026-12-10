/**
 * The tray-dot rules a person edits in Settings are shown at once and then
 * written to the server's settings. A write that fails or is refused stored
 * nothing, so the editor must go back to the rules the server holds.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const config = vi.hoisted(() => ({
    stored: /** @type {Record<string, unknown>} */ ({}),
    setString: vi.fn(async (key, value) => {
        config.stored[key] = value;
    })
}));

vi.mock('../../../services/config', () => ({
    default: {
        getString: vi.fn(async (key, defaultValue) => config.stored[key] ?? defaultValue),
        setString: config.setString
    }
}));

import { normalizeTrayDotRules } from '../../../shared/utils/trayDot';
import { useTrayDotSettingsStore } from '../trayDot';

describe('the tray-dot rules setting', () => {
    beforeEach(() => {
        setActivePinia(createPinia());
        config.stored = {};
        config.setString.mockClear();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    // Passing proves the editor shows the stored rules again after a write that was not stored.
    test('shows the stored rules again when a change is not stored', async () => {
        const store = useTrayDotSettingsStore();
        await store.initTrayDotSettings();
        const stored = JSON.parse(JSON.stringify(store.rules));
        const changed = normalizeTrayDotRules({ fallback: 'off', colors: [] });
        expect(changed).not.toEqual(stored);
        config.setString.mockRejectedValueOnce(new Error('refused'));
        await store.setTrayDotRules(changed);
        expect(store.rules).toEqual(stored);
    });

    // Passing proves a change the server accepted stays shown.
    test('keeps a change that was stored', async () => {
        const store = useTrayDotSettingsStore();
        await store.initTrayDotSettings();
        const changed = normalizeTrayDotRules({ fallback: 'off', colors: [] });
        await store.setTrayDotRules(changed);
        expect(config.setString).toHaveBeenCalledWith('VRCX_trayDotRules', JSON.stringify(changed));
        expect(store.rules).toEqual(changed);
    });
});
