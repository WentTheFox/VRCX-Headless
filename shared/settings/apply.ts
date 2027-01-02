/**
 * Applies a committed settings write to a process's own stores: the server
 * after it commits a client's write, another client when it hears of one.
 *
 * Settings stores cannot be re-read (their initialisers are private), so
 * this does what the initialiser does for one key: parse the stored string
 * with the row's getter and default, then assign the row's fields, through a
 * rule, a field set or a named apply function copied from the initialiser
 * (`shared/protocol/settings-keys.ts` names which). The row's effect is each
 * side's own: this module never runs one.
 *
 * Upstream's exported constants and helpers come in as {@link SettingsHelpers},
 * so this module imports nothing from upstream; the constants upstream keeps
 * inside a store's setup are copied here, and
 * `server/test/contract/settings-table.test.ts` compares each copy, and each
 * apply function, with the initialiser's lines in {@link INITIALISER_LINES}.
 */
import type { SettingsKeyRow, SettingsStoreName } from '../protocol/settings-keys.ts';
import { asText } from '../protocol/text.ts';

/** Upstream's exported constants and helpers the rules use. */
export type SettingsHelpers = {
    appFontFamilies: readonly string[];
    appFontDefaultKey: string;
    appCjkFontPacks: readonly string[];
    appCjkFontPackDefaultKey: string;
    languageCodes: readonly string[];
    themeConfig: Readonly<Record<string, { isDark?: unknown }>>;
    searchLimitMin: number;
    searchLimitMax: number;
    tableMaxSizeMin: number;
    tableMaxSizeMax: number;
    defaultSearchLimit: number;
    defaultMaxTableSize: number;
    sharedFeedFiltersDefaults: unknown;
    normalizeTrayDotRules: (raw: unknown) => unknown;
    /** Where the process can tell; the server cannot, and keeps the field it has. */
    systemIsDarkMode?: () => boolean;
};

export type SettingsStores = Partial<Record<SettingsStoreName, Record<string, any>>>;

export type SettingsApplyContext = {
    stores: SettingsStores;
    helpers: SettingsHelpers;
    /** A stored config value, for the one rule that combines two keys. */
    read: (key: string) => Promise<string | null>;
};

// Constants upstream declares inside a store's setup, copied.
const MAX_TABLE_PAGE_SIZE = 1000;
const DEFAULT_TABLE_PAGE_SIZES = [10, 15, 20, 25, 50, 100];
const TRUST_COLOR_DEFAULTS = Object.freeze({
    untrusted: '#CCCCCC',
    basic: '#1778FF',
    known: '#2BCF5C',
    trusted: '#FF7B42',
    veteran: '#B18FFF',
    vip: '#FF2626',
    troll: '#782F2F'
});
const DEFAULT_SIDEBAR_SORT_METHODS = ['Sort Private to Bottom', 'Sort by Time in Instance', 'Sort by Last Active'];
const DEFAULT_AVATAR_PROVIDERS = ['https://api.avtrdb.com/v3/avatar/search/vrcx'];
const OLD_AVATAR_PROVIDER = 'https://avtr.just-h.party/vrcx_search.php';
const AVATAR_PROVIDER_V1 = 'https://api.avtrdb.com/v1/avatar/search/vrcx';
const AVATAR_PROVIDER_V2 = 'https://api.avtrdb.com/v2/avatar/search/vrcx';
const AVATAR_PROVIDER_V3 = 'https://api.avtrdb.com/v3/avatar/search/vrcx';

/** The constants the upstream lines below use, for the drift test. */
export const COPIED_CONSTANTS = {
    MAX_TABLE_PAGE_SIZE,
    DEFAULT_TABLE_PAGE_SIZES,
    TRUST_COLOR_DEFAULTS,
    DEFAULT_SIDEBAR_SORT_METHODS,
    DEFAULT_AVATAR_PROVIDERS
} as const;

const clampInt = (value: unknown, min: number, max: number) => {
    const n = parseInt(asText(value), 10);
    return Math.min(max, Math.max(min, n));
};

function normalizeTablePageSizes(input: unknown): number[] {
    const values = (Array.isArray(input) ? input : DEFAULT_TABLE_PAGE_SIZES)
        .map((v) => parseInt(String(v), 10))
        .filter((v) => v > 0 && v <= MAX_TABLE_PAGE_SIZE);
    const uniqueSorted = Array.from(new Set(values)).toSorted((a, b) => a - b);
    return uniqueSorted.length ? uniqueSorted : [...DEFAULT_TABLE_PAGE_SIZES];
}

function normalizeTableDensity(value: unknown): string {
    if (['standard', 'comfortable', 'compact', 'extra-compact'].includes(value as string)) {
        return value as string;
    }
    return 'standard';
}

function resolveLastDarkTheme(helpers: SettingsHelpers, value: unknown, fallback = 'dark'): string {
    const normalized = asText(value || '').trim();
    return helpers.themeConfig[normalized]?.isDark === true ? normalized : fallback;
}

/** {@link namedDefault}'s answer for a row whose default is a literal, not a named constant. */
const NOT_NAMED = Symbol('not named');

/** A default the table names by its upstream constant, built; {@link NOT_NAMED} for a literal one. */
function namedDefault(row: SettingsKeyRow, helpers: SettingsHelpers): unknown {
    switch (row.parse.default) {
        case 'DEFAULT_TABLE_PAGE_SIZES':
            return [...DEFAULT_TABLE_PAGE_SIZES];
        case 'TRUST_COLOR_DEFAULTS':
            return { ...TRUST_COLOR_DEFAULTS };
        case 'sharedFeedFiltersDefaults':
            return structuredClone(helpers.sharedFeedFiltersDefaults);
        case 'APP_FONT_DEFAULT_KEY':
            return helpers.appFontDefaultKey;
        case 'APP_CJK_FONT_PACK_DEFAULT_KEY':
            return helpers.appCjkFontPackDefaultKey;
        case 'DEFAULT_SEARCH_LIMIT':
            return helpers.defaultSearchLimit;
        case 'DEFAULT_MAX_TABLE_SIZE':
            return helpers.defaultMaxTableSize;
        default:
            break;
    }
    switch (row.key) {
        case 'VRCX_sidebarSortMethods':
            return [...DEFAULT_SIDEBAR_SORT_METHODS];
        case 'VRCX_avatarRemoteDatabaseProviderList':
            return [...DEFAULT_AVATAR_PROVIDERS];
        default:
            return NOT_NAMED;
    }
}

/**
 * The stored string as the row's getter and default read it, then JSON
 * parsed for a JSON row, as the initialiser does.
 */
export function parseStored(row: SettingsKeyRow, stored: string | null, helpers: SettingsHelpers): unknown {
    const missing = stored === null || stored === 'undefined';
    const named = namedDefault(row, helpers);
    if (row.parse.json) {
        if (!missing) {
            return JSON.parse(stored);
        }
        // A literal default is the JSON text the initialiser parses (`'[]'` is a list); a named one is built already.
        return named === NOT_NAMED ? JSON.parse(row.parse.default as string) : named;
    }
    const fallback = named === NOT_NAMED ? row.parse.default : named;
    if (missing) {
        return fallback;
    }
    switch (row.parse.getter) {
        case 'getBool':
            return stored === 'true';
        case 'getInt': {
            const parsed = parseInt(stored, 10);
            return Number.isNaN(parsed) ? fallback : parsed;
        }
        case 'getFloat': {
            const parsed = parseFloat(stored);
            return Number.isNaN(parsed) ? fallback : parsed;
        }
        default:
            return stored;
    }
}

type Rule = (value: any, raw: string | null, context: SettingsApplyContext, row: SettingsKeyRow) => unknown;

/** What the initialiser does to the read value before it assigns it, by lowercased key. */
const RULES: Record<string, Rule> = {
    vrcx_tablepagesizes: (value) => normalizeTablePageSizes(value),
    vrcx_weekstartson: (value) => ([0, 1, 6].includes(value) ? value : 1),
    vrcx_navpanelwidth: (value) => clampInt(value, 64, 480),
    vrcx_cjkfontpack: (value, _raw, { helpers }) =>
        helpers.appCjkFontPacks.includes(value) ? value : helpers.appCjkFontPackDefaultKey,
    vrcx_lastdarktheme: (value, _raw, { stores, helpers }) => {
        const themeMode = stores.appearanceSettings?.themeMode;
        const fallbackDarkTheme = helpers.themeConfig[themeMode]?.isDark === true ? themeMode : 'dark';
        return resolveLastDarkTheme(helpers, value, fallbackDarkTheme);
    },
    vrcx_biolanguage: (value, _raw, { helpers }) => (!value || !helpers.languageCodes.includes(value) ? 'en' : value),
    vrcx_sentryenabled: (value) => value === 'true',
    vrcx_notificationttsvoice: (value) => Number(value),
    vrcx_notificationtimeout: (value) => Number(value),
    vrcx_overlayhand: (value) => String(value),
    vrcx_searchlimit: (value, _raw, { helpers }) =>
        Math.min(helpers.searchLimitMax, Math.max(helpers.searchLimitMin, value)),
    // Not the initialiser's, which reads the key as stored: the range upstream's table limits dialog clamps it to
    // before it writes, held here too so the store field and the database get the same value.
    vrcx_maxtablesize_v2: (value, _raw, { helpers }) =>
        Math.min(helpers.tableMaxSizeMax, Math.max(helpers.tableMaxSizeMin, value)),
    vrcx_traydotrules: (_value, raw, { helpers }) => helpers.normalizeTrayDotRules(raw),
    // As the store's clampTempAutoAcceptHours: anything that is not a number reads as the default.
    vrcxheadless_tempautoaccepthours: (value) =>
        Number.isNaN(parseInt(String(value), 10)) ? 12 : clampInt(value, 1, 72)
};

type FieldSet = (store: Record<string, any>, value: any) => void;

/** Keys that feed several refs, assigned together as the initialiser does. */
const FIELD_SETS: Record<string, FieldSet> = {
    vrcx_sidebarsortmethods: (store, value) => {
        store.sidebarSortMethods = value;
        if (store.sidebarSortMethods?.length === 3) {
            store.sidebarSortMethod1 = store.sidebarSortMethods[0];
            store.sidebarSortMethod2 = store.sidebarSortMethods[1];
            store.sidebarSortMethod3 = store.sidebarSortMethods[2];
        }
    }
};

type ApplyFunction = (
    store: Record<string, any>,
    value: any,
    raw: string | null,
    context: SettingsApplyContext,
    row: SettingsKeyRow
) => unknown;

/** The named apply functions of the table, each copied from its initialiser. */
export const APPLY_FUNCTIONS: Record<string, ApplyFunction> = {
    themeMode: (store, value, _raw, { helpers }) => {
        store.themeMode = value;
        if (value === 'light') {
            store.isDarkMode = false;
        } else if (value === 'system') {
            store.isDarkMode = helpers.systemIsDarkMode?.() ?? store.isDarkMode;
        } else {
            store.isDarkMode = true;
        }
    },
    // Loading the locale is the client's effect; the field is what the server keeps.
    appLanguage: (store, value) => {
        store.appLanguage = value || 'en';
    },
    // `setTablePageSize` writes the key again, so its clamp is copied instead of called.
    tablePageSize: (store, value) => {
        store.tablePageSize = clampInt(value, 1, MAX_TABLE_PAGE_SIZE);
    },
    tableDensity: async (store, _value, _raw, { read }) => {
        const tableDensityConfig = await read('VRCX_tableDensity');
        const compactTableModeConfig = (await read('VRCX_compactTableMode')) === 'true';
        store.tableDensity = normalizeTableDensity(
            tableDensityConfig || (compactTableModeConfig ? 'compact' : 'standard')
        );
    },
    // The initialiser keeps the defaults whatever is stored (the row is `resetAtStart`).
    trustColor: (store) => {
        store.trustColor = { ...TRUST_COLOR_DEFAULTS };
    },
    appFont: (store, value, _raw, { helpers }, row) => {
        if (row.key === 'VRCX_customFontFamily') {
            store.customFontFamily = value || '';
            return;
        }
        store.appFontFamily =
            value === 'custom' ? 'custom' : helpers.appFontFamilies.includes(value) ? value : helpers.appFontDefaultKey;
    },
    // The migration in `initSharedFeedFilters` ran in the process that wrote the value.
    sharedFeedFilters: (store, value) => {
        store.sharedFeedFilters = value;
    },
    autoUpdateVRCX: (store, value) => {
        store.autoUpdateVRCX = value === 'Auto Install' ? 'Auto Download' : value;
        if (store.noUpdater) {
            store.autoUpdateVRCX = 'Off';
        }
    },
    // The store's fields are computed refs whose setters write the key again: the state is set instead.
    photonTimeouts: (store, value, _raw, _context, row) => {
        if (row.key === 'VRCX_photonLobbyTimeoutThreshold') {
            store.state.photonLobbyTimeoutThreshold = value;
        } else {
            store.state.photonOverlayMessageTimeout = Number(value);
        }
    },
    photonEventTypeFilter: (store, value) => {
        store.photonEventTableTypeFilter = value;
        store.photonEventTable.filters[1].value = store.photonEventTableTypeFilter;
        store.photonEventTablePrevious.filters[1].value = store.photonEventTableTypeFilter;
    },
    chatboxBlacklists: (store, _value, raw, _context, row) => {
        if (row.key === 'VRCX_chatboxUserBlacklist') {
            store.chatboxUserBlacklist = new Map(Object.entries(JSON.parse(raw || '{}')));
            return;
        }
        if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) {
                store.chatboxBlacklist = arr;
            }
        }
    },
    avatarProviders: (store, value) => {
        store.avatarRemoteDatabaseProviderList = (value as string[])
            .filter((u) => u !== OLD_AVATAR_PROVIDER)
            .map((u) => (u === AVATAR_PROVIDER_V1 || u === AVATAR_PROVIDER_V2 ? AVATAR_PROVIDER_V3 : u));
        if (store.avatarRemoteDatabaseProviderList.length > 0) {
            store.avatarRemoteDatabaseProvider = store.avatarRemoteDatabaseProviderList[0];
        }
    }
};

/**
 * For each apply function and rule, initialiser lines (whitespace collapsed)
 * that must still be in the upstream file: the contract test fails when one
 * is gone, so the copy above is checked again at the next sync.
 */
export const INITIALISER_LINES: Record<string, { file: string; lines: readonly string[] }> = {
    themeMode: {
        file: 'shared/utils/base/ui.js',
        lines: [
            "if (initThemeMode === 'light') { isDarkMode = false; } else if (initThemeMode === 'system') { isDarkMode = systemIsDarkMode(); } else { isDarkMode = true; }"
        ]
    },
    appLanguage: { file: 'stores/settings/appearance.js', lines: ["appLanguage.value = 'en';"] },
    tablePageSize: {
        file: 'stores/settings/appearance.js',
        lines: [
            'const processedSize = clampInt(size, 1, MAX_TABLE_PAGE_SIZE);',
            'const MAX_TABLE_PAGE_SIZE = 1000;',
            'const n = parseInt(value, 10); return Math.min(max, Math.max(min, n));'
        ]
    },
    tablePageSizes: {
        file: 'stores/settings/appearance.js',
        lines: [
            'const DEFAULT_TABLE_PAGE_SIZES = [10, 15, 20, 25, 50, 100];',
            'tablePageSizes.value = normalizeTablePageSizes(JSON.parse(tablePageSizesConfig));',
            '.filter((v) => v > 0 && v <= MAX_TABLE_PAGE_SIZE);'
        ]
    },
    tableDensity: {
        file: 'stores/settings/appearance.js',
        lines: [
            "tableDensityConfig || (compactTableModeConfig ? 'compact' : 'standard')",
            "if (['standard', 'comfortable', 'compact', 'extra-compact'].includes(value)) { return value; } return 'standard';"
        ]
    },
    trustColor: {
        file: 'stores/settings/appearance.js',
        lines: [
            'trustColor.value = { ...TRUST_COLOR_DEFAULTS };',
            "untrusted: '#CCCCCC', basic: '#1778FF', known: '#2BCF5C', trusted: '#FF7B42', veteran: '#B18FFF', vip: '#FF2626', troll: '#782F2F'"
        ]
    },
    appFont: {
        file: 'stores/settings/appearance.js',
        lines: [
            "if (value === 'custom') return 'custom'; return APP_FONT_FAMILIES.includes(value) ? value : APP_FONT_DEFAULT_KEY;",
            "customFontFamily.value = customFontFamilyConfig || '';"
        ]
    },
    sidebarSortMethods: {
        file: 'stores/settings/appearance.js',
        lines: [
            'if (sidebarSortMethods.value?.length === 3) { sidebarSortMethod1.value = sidebarSortMethods.value[0]; sidebarSortMethod2.value = sidebarSortMethods.value[1]; sidebarSortMethod3.value = sidebarSortMethods.value[2]; }'
        ]
    },
    lastDarkTheme: {
        file: 'stores/settings/appearance.js',
        lines: [
            "const fallbackDarkTheme = THEME_CONFIG[initThemeMode]?.isDark === true ? initThemeMode : 'dark';",
            "const normalized = String(value || '').trim(); return THEME_CONFIG[normalized]?.isDark === true ? normalized : fallback;"
        ]
    },
    navPanelWidth: {
        file: 'stores/settings/appearance.js',
        lines: ['navWidth.value = clampInt(navWidthConfig, 64, 480);']
    },
    weekStartsOn: {
        file: 'stores/settings/appearance.js',
        lines: ['[0, 1, 6].includes(weekStartsOnConfig) ? weekStartsOnConfig : 1']
    },
    cjkFontPack: {
        file: 'stores/settings/appearance.js',
        lines: ['return APP_CJK_FONT_PACKS.includes(value) ? value : APP_CJK_FONT_PACK_DEFAULT_KEY;']
    },
    bioLanguage: {
        file: 'stores/settings/advanced.js',
        lines: ["if (!bioLanguageConfig || !languageCodes.includes(bioLanguageConfig)) { bioLanguage.value = 'en'; }"]
    },
    sentry: {
        file: 'stores/settings/advanced.js',
        lines: ["sentryErrorReporting.value = sentryErrorReportingConfig === 'true';"]
    },
    notificationNumbers: {
        file: 'stores/settings/notifications.js',
        lines: [
            'notificationTTSVoice.value = Number(notificationTTSVoiceConfig);',
            'notificationTimeout.value = Number(notificationTimeoutConfig);'
        ]
    },
    sharedFeedFilters: {
        file: 'stores/settings/notifications.js',
        lines: ['sharedFeedFilters.value = JSON.parse(sharedFeedFiltersConfig);']
    },
    overlayHand: { file: 'stores/settings/wristOverlay.js', lines: ['overlayHand.value = String(overlayHandConfig);'] },
    trayDotRules: {
        file: 'stores/settings/trayDot.js',
        lines: ["rules.value = normalizeTrayDotRules(await configRepository.getString('VRCX_trayDotRules', null));"]
    },
    tempAutoAcceptHours: {
        file: 'stores/settings/tempAutoAccept.js',
        lines: [
            "hours.value = clampTempAutoAcceptHours(await configRepository.getInt('VRCXHeadless_tempAutoAcceptHours', 12));",
            'export const TEMP_AUTO_ACCEPT_HOURS_MIN = 1;',
            'export const TEMP_AUTO_ACCEPT_HOURS_MAX = 72;'
        ]
    },
    searchLimit: {
        file: 'stores/vrcx.js',
        lines: [
            'if (searchLimit.value < SEARCH_LIMIT_MIN) { searchLimit.value = SEARCH_LIMIT_MIN; }',
            'if (searchLimit.value > SEARCH_LIMIT_MAX) { searchLimit.value = SEARCH_LIMIT_MAX; }'
        ]
    },
    autoUpdateVRCX: {
        file: 'stores/vrcxUpdater.js',
        lines: [
            "if (VRCX_autoUpdateVRCX === 'Auto Install') { autoUpdateVRCX.value = 'Auto Download'; } else { autoUpdateVRCX.value = VRCX_autoUpdateVRCX; } if (noUpdater.value) { autoUpdateVRCX.value = 'Off'; }"
        ]
    },
    photonTimeouts: {
        file: 'stores/photon.js',
        lines: [
            'photonLobbyTimeoutThreshold.value = photonLobbyTimeoutThresholdConfig;',
            'photonOverlayMessageTimeout.value = Number(photonOverlayMessageTimeoutConfig);',
            'state.photonLobbyTimeoutThreshold = value;',
            'state.photonOverlayMessageTimeout = value;'
        ]
    },
    photonEventTypeFilter: {
        file: 'stores/photon.js',
        lines: [
            'photonEventTableTypeFilter.value = JSON.parse(photonEventTableTypeFilterConfig);',
            'photonEventTable.value.filters[1].value = photonEventTableTypeFilter.value;',
            'photonEventTablePrevious.value.filters[1].value = photonEventTableTypeFilter.value;'
        ]
    },
    chatboxBlacklists: {
        file: 'stores/photon.js',
        lines: [
            "chatboxUserBlacklist.value = new Map(Object.entries(JSON.parse(chatboxUserBlacklistConfig || '{}')));",
            'const arr = JSON.parse(chatboxKeywordBlacklistConfig); if (Array.isArray(arr)) { chatboxBlacklist.value = arr; }'
        ]
    },
    avatarProviders: {
        file: 'stores/avatarProvider.js',
        lines: [
            "const deprecated = 'https://avtr.just-h.party/vrcx_search.php';",
            "const v1 = 'https://api.avtrdb.com/v1/avatar/search/vrcx';",
            "const v2 = 'https://api.avtrdb.com/v2/avatar/search/vrcx';",
            "const v3 = 'https://api.avtrdb.com/v3/avatar/search/vrcx';",
            '.filter((u) => u !== deprecated) .map((u) => (u === v1 || u === v2 ? v3 : u));',
            'if (avatarRemoteDatabaseProviderList.value.length > 0) { avatarRemoteDatabaseProvider.value = avatarRemoteDatabaseProviderList.value[0]; }'
        ]
    }
};

/**
 * Assigns `row`'s fields from the value just stored (`null`: removed).
 *
 * @returns The value as the initialiser would hold it, for the row's effect
 * @throws When the row's store is not there, or a JSON value does not parse
 */
export async function applySetting(
    row: SettingsKeyRow,
    stored: string | null,
    context: SettingsApplyContext
): Promise<unknown> {
    const store = context.stores[row.store];
    if (store === undefined) {
        throw new Error(`No ${row.store} store to apply ${row.key} to`);
    }
    const key = row.key.toLowerCase();
    let value = parseStored(row, stored, context.helpers);
    if (row.apply !== null) {
        await APPLY_FUNCTIONS[row.apply](store, value, stored, context, row);
        return value;
    }
    const rule = RULES[key];
    if (rule !== undefined) {
        value = rule(value, stored, context, row);
    }
    const fieldSet = FIELD_SETS[key];
    if (fieldSet !== undefined) {
        fieldSet(store, value);
        return value;
    }
    for (const field of row.fields) {
        store[field] = value;
    }
    return value;
}

/** The lowercased keys with a rule or a field set, for the contract test. */
export const RULE_KEYS: readonly string[] = Object.keys(RULES);
export const FIELD_SET_KEYS: readonly string[] = Object.keys(FIELD_SETS);
