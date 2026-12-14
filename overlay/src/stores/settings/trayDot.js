import { ref } from 'vue';
import { defineStore } from 'pinia';

import { createOptimisticSetting } from '../../shared/utils/optimisticSetting';
import { normalizeTrayDotRules } from '../../shared/utils/trayDot';

import configRepository from '../../services/config';

/**
 * Fork-owned (CLAUDE.md §5): which unseen notification / friend-log types light
 * the tray icon (and the browser favicon) in which color. Stored through
 * `configRepository`, which lives on the server, so every client on the same
 * server/account shares it. Shape and semantics: `shared/utils/trayDot.js`.
 */
export const useTrayDotSettingsStore = defineStore('TrayDotSettings', () => {
    const rules = ref(normalizeTrayDotRules(null));
    const loaded = ref(false);

    async function initTrayDotSettings() {
        rules.value = normalizeTrayDotRules(await configRepository.getString('VRCX_trayDotRules', null));
        loaded.value = true;
    }

    // The value the initialiser reads, without showing it: a newer edit may be on screen by the time it arrives.
    const readStoredRules = async () =>
        normalizeTrayDotRules(await configRepository.getString('VRCX_trayDotRules', null));

    const saveRules = createOptimisticSetting({
        name: 'the tray dot rules',
        show: (value) => {
            rules.value = value;
        },
        write: (value) => configRepository.setString('VRCX_trayDotRules', JSON.stringify(value)),
        readStored: readStoredRules
    });

    /**
     * Shows the new rules at once; a write that fails or is refused shows the stored rules again.
     *
     * @param {unknown} next
     */
    async function setTrayDotRules(next) {
        await saveRules(normalizeTrayDotRules(next));
    }

    initTrayDotSettings();

    return { rules, loaded, initTrayDotSettings, setTrayDotRules };
});
