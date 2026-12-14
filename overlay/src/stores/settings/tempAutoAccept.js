import { ref } from 'vue';
import { defineStore } from 'pinia';

import configRepository from '../../services/config';
import { createOptimisticSetting } from '../../shared/utils/optimisticSetting';

/**
 * Fork-owned: how many hours the temporary auto-accept list stays on once it
 * is turned on, where a VRCX server holds the list
 * (`server/src/features/temp-auto-accept.ts`). A shared setting, like every
 * other one stored through `configRepository`.
 */
export const TEMP_AUTO_ACCEPT_HOURS_DEFAULT = 12;
export const TEMP_AUTO_ACCEPT_HOURS_MIN = 1;
export const TEMP_AUTO_ACCEPT_HOURS_MAX = 72;

/**
 * @param {unknown} value
 * @returns {number} Whole hours within the allowed range; the default for anything that is not a number
 */
export function clampTempAutoAcceptHours(value) {
    const hours = parseInt(String(value), 10);
    if (Number.isNaN(hours)) {
        return TEMP_AUTO_ACCEPT_HOURS_DEFAULT;
    }
    return Math.min(TEMP_AUTO_ACCEPT_HOURS_MAX, Math.max(TEMP_AUTO_ACCEPT_HOURS_MIN, hours));
}

export const useTempAutoAcceptSettingsStore = defineStore('TempAutoAcceptSettings', () => {
    const hours = ref(TEMP_AUTO_ACCEPT_HOURS_DEFAULT);

    async function initTempAutoAcceptSettings() {
        hours.value = clampTempAutoAcceptHours(await configRepository.getInt('VRCXHeadless_tempAutoAcceptHours', 12));
    }

    // The value the initialiser reads, without showing it: a newer edit may be on screen by the time it arrives.
    const readStoredHours = async () =>
        clampTempAutoAcceptHours(await configRepository.getInt('VRCXHeadless_tempAutoAcceptHours', 12));

    const saveHours = createOptimisticSetting({
        name: 'the temporary auto-accept hours',
        show: (value) => {
            hours.value = value;
        },
        write: (value) => configRepository.setInt('VRCXHeadless_tempAutoAcceptHours', value),
        readStored: readStoredHours
    });

    /**
     * Shows the new hours at once; a write that fails or is refused shows the stored hours again.
     *
     * @param {unknown} next
     */
    async function setTempAutoAcceptHours(next) {
        await saveHours(clampTempAutoAcceptHours(next));
    }

    initTempAutoAcceptSettings();

    return { hours, initTempAutoAcceptSettings, setTempAutoAcceptHours };
});
