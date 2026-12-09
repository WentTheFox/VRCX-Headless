import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../../../services/config', () => ({
    default: {
        getString: vi.fn(async (_key, defaultValue) => defaultValue),
        getBool: vi.fn(async (_key, defaultValue) => defaultValue),
        getInt: vi.fn(async (_key, defaultValue) => defaultValue),
        getFloat: vi.fn(async (_key, defaultValue) => defaultValue),
        setString: vi.fn(),
        setBool: vi.fn(),
        setInt: vi.fn(),
        setFloat: vi.fn()
    }
}));
vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));
vi.mock('../../modal', () => ({ useModalStore: () => ({}) }));
vi.mock('../../vr', () => ({ useVrStore: () => ({ saveOpenVROption: vi.fn() }) }));

import { useNotificationsSettingsStore } from '../notifications';

const voices = [
    { name: 'Microsoft David', lang: 'en-US' },
    { name: 'Microsoft Zira', lang: 'en-US' },
    { name: 'Microsoft Szabolcs', lang: 'hu-HU' }
];

async function loadVoices(platform) {
    vi.stubGlobal('navigator', { platform });
    const store = useNotificationsSettingsStore();
    // the store re-reads the voice list 5 s after init
    await vi.advanceTimersByTimeAsync(5000);
    return store.TTSvoices.map((voice) => voice.name);
}

describe('TTS voice list on the Electron client', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        vi.stubGlobal('LINUX', true);
        vi.stubGlobal('speechSynthesis', { getVoices: () => voices, cancel: vi.fn(), speak: vi.fn() });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    test('keeps every voice on Windows', async () => {
        expect(await loadVoices('Win32')).toEqual(['Microsoft David', 'Microsoft Zira', 'Microsoft Szabolcs']);
    });

    test('keeps one English voice per language on Linux', async () => {
        expect(await loadVoices('Linux x86_64')).toEqual(['Microsoft David']);
    });
});
