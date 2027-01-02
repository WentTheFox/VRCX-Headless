/**
 * Upstream's constants and helpers that `shared/settings/apply.ts` needs to
 * apply a setting the way its store's initialiser does. Kept apart from the
 * apply code because `shared/` imports nothing from upstream; the server and
 * both clients use this one module.
 */
import { languageCodes } from '../../vrcx-patched/src/localization/locales.mjs';
import {
    APP_CJK_FONT_PACK_DEFAULT_KEY,
    APP_CJK_FONT_PACKS,
    APP_FONT_DEFAULT_KEY,
    APP_FONT_FAMILIES,
    DEFAULT_MAX_TABLE_SIZE,
    DEFAULT_SEARCH_LIMIT,
    SEARCH_LIMIT_MAX,
    SEARCH_LIMIT_MIN,
    sharedFeedFiltersDefaults,
    TABLE_MAX_SIZE_MAX,
    TABLE_MAX_SIZE_MIN,
    THEME_CONFIG
} from '../../vrcx-patched/src/shared/constants/index.js';
import { normalizeTrayDotRules } from '../../vrcx-patched/src/shared/utils/trayDot.js';

import type { SettingsHelpers } from '../../shared/settings/apply.ts';

export const UPSTREAM_SETTINGS_HELPERS: SettingsHelpers = {
    appFontFamilies: APP_FONT_FAMILIES,
    appFontDefaultKey: APP_FONT_DEFAULT_KEY,
    appCjkFontPacks: APP_CJK_FONT_PACKS,
    appCjkFontPackDefaultKey: APP_CJK_FONT_PACK_DEFAULT_KEY,
    languageCodes,
    themeConfig: THEME_CONFIG,
    searchLimitMin: SEARCH_LIMIT_MIN,
    searchLimitMax: SEARCH_LIMIT_MAX,
    tableMaxSizeMin: TABLE_MAX_SIZE_MIN,
    tableMaxSizeMax: TABLE_MAX_SIZE_MAX,
    defaultSearchLimit: DEFAULT_SEARCH_LIMIT,
    defaultMaxTableSize: DEFAULT_MAX_TABLE_SIZE,
    sharedFeedFiltersDefaults,
    normalizeTrayDotRules
};
