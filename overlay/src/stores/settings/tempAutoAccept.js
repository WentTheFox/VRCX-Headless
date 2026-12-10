import { ref } from 'vue';
import { defineStore } from 'pinia';

import configRepository from '../../services/config';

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

    /** @param {unknown} next */
    async function setTempAutoAcceptHours(next) {
        hours.value = clampTempAutoAcceptHours(next);
        await configRepository.setInt('VRCXHeadless_tempAutoAcceptHours', hours.value);
    }

    initTempAutoAcceptSettings();

    return { hours, initTempAutoAcceptSettings, setTempAutoAcceptHours };
});
