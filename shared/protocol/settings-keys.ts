/**
 * The settings keys: which store fields each config key feeds, how the
 * store's initialiser reads it, and what else a change to it must do.
 *
 * A setting changes as an ordinary config write. Settings stores cannot be
 * re-read (their initialisers are private), so whoever applies a write from
 * outside (the server after it commits one, another client when it hears of
 * one) parses the stored value with the row's rule and assigns the row's
 * fields. A key not in this table changes no store field anywhere.
 *
 * Built from upstream's initialisers (record
 * `docs/decisions/0017-settings-key-table.md`). The server applies a client's
 * committed write with it (`server/src/commit/settings-apply.ts`), and the
 * assignment itself is `shared/settings/apply.ts`.
 * `server/test/contract/settings-table.test.ts` checks it against upstream.
 */

/** Pinia ids as `createGlobalStores()` names them, plus the stores outside it. */
export type SettingsStoreName =
    | 'generalSettings'
    | 'appearanceSettings'
    | 'advancedSettings'
    | 'notificationsSettings'
    | 'discordPresenceSettings'
    | 'wristOverlaySettings'
    | 'trayDotSettings'
    | 'tempAutoAcceptSettings'
    | 'vrcx'
    | 'vrcxUpdater'
    | 'photon'
    | 'avatarProvider';

export type SettingsGetter = 'getBool' | 'getInt' | 'getFloat' | 'getString';

/** What a write must hold. Numbers may arrive as strings: several setters write them with `setString`. */
export type SettingsValueType = 'boolean' | 'integer' | 'number' | 'string' | 'json';

export type SettingsParse = {
    /** The `configRepository` getter the initialiser calls. */
    getter: SettingsGetter;
    /** Its default, or the name of the upstream constant it passes. */
    default: unknown;
    /** The stored string is a JSON document the initialiser parses. */
    json?: boolean;
    /** What the initialiser does to the value beyond the getter, in its words. */
    rule?: string;
};

export type SettingsKeyRow = {
    /** As the setter writes it; stored lowercased. */
    key: string;
    store: SettingsStoreName;
    /** The refs the initialiser assigns from this key; several make a field set, assigned together. */
    fields: readonly string[];
    /** A named apply function, for a key whose initialiser does more than assign (a migration, a merge, a reset). */
    apply: string | null;
    parse: SettingsParse;
    type: SettingsValueType;
    /** The setter's side effect beyond the assignment, where there is one. */
    effect: string | null;
    /** One JSON document a person edits as a whole: a write must name the version it was based on. */
    wholeValue: boolean;
    /** The initialiser overwrites the stored value with its defaults at every start, in every process. */
    resetAtStart?: boolean;
    /** Its effect on a client is a page-wide restyle or reload that cannot be run from outside. */
    clientReload?: boolean;
    /** What a JSON value must be, where upstream indexes or iterates it without checking. */
    shape?: SettingsShape;
};

/** An array, or an object holding each of `keys` as an object. */
export type SettingsShape = { kind: 'array' } | { kind: 'object'; keys?: readonly string[] };

const TYPES: Record<SettingsGetter, SettingsValueType> = {
    getBool: 'boolean',
    getInt: 'integer',
    getFloat: 'number',
    getString: 'string'
};

type Extra = Partial<Pick<SettingsKeyRow, 'apply' | 'effect' | 'wholeValue' | 'resetAtStart' | 'clientReload'>>;

/** A rule only where the initialiser has one, so a row without one has no `rule` key. */
const withRule = (parse: SettingsParse, rule?: string): SettingsParse => (rule ? { ...parse, rule } : parse);

const bool = (value: boolean): SettingsParse => ({ getter: 'getBool', default: value });
const int = (value: number | string, rule?: string) => withRule({ getter: 'getInt', default: value }, rule);
const float = (value: number): SettingsParse => ({ getter: 'getFloat', default: value });
const str = (value: string | null, rule?: string) => withRule({ getter: 'getString', default: value }, rule);
const json = (value: string, rule?: string) => withRule({ getter: 'getString', default: value, json: true }, rule);

function row(
    store: SettingsStoreName,
    key: string,
    fields: string | readonly string[],
    parse: SettingsParse,
    extra: Extra = {}
): SettingsKeyRow {
    return {
        key,
        store,
        fields: typeof fields === 'string' ? [fields] : fields,
        apply: extra.apply ?? null,
        parse,
        type: parse.json ? 'json' : TYPES[parse.getter],
        effect: extra.effect ?? null,
        wholeValue: extra.wholeValue ?? false,
        ...(extra.resetAtStart ? { resetAtStart: true } : {}),
        ...(extra.clientReload ? { clientReload: true } : {})
    };
}

const general = (key: string, fields: string | readonly string[], parse: SettingsParse, extra?: Extra) =>
    row('generalSettings', key, fields, parse, extra);
const appearance = (key: string, fields: string | readonly string[], parse: SettingsParse, extra?: Extra) =>
    row('appearanceSettings', key, fields, parse, extra);
const advanced = (key: string, fields: string | readonly string[], parse: SettingsParse, extra?: Extra) =>
    row('advancedSettings', key, fields, parse, extra);
const notifications = (key: string, fields: string | readonly string[], parse: SettingsParse, extra?: Extra) =>
    row('notificationsSettings', key, fields, parse, extra);
const discord = (key: string, parse: SettingsParse) =>
    row('discordPresenceSettings', key, key, parse, { effect: 'saveDiscordOption' });
const wrist = (key: string, fields: string | readonly string[], parse: SettingsParse, extra?: Extra) =>
    row('wristOverlaySettings', key, fields, parse, extra);

const APP_LAUNCHER = 'handleSetAppLauncherSettings (native, on the desktop)';

export const SETTINGS_KEYS: readonly SettingsKeyRow[] = [
    // initGeneralSettings
    general('VRCX_StartAtWindowsStartup', 'isStartAtWindowsStartup', bool(false), {
        effect: 'AppApi.SetStartup (native, on the desktop; the initialiser also runs it at every start)'
    }),
    general('VRCX_localFavoriteFriendsGroups', 'localFavoriteFriendsGroups', json('[]'), {
        effect: 'friendStore.updateLocalFavoriteFriends',
        wholeValue: true
    }),
    general('VRCX_udonExceptionLogging', 'udonExceptionLogging', bool(false)),
    general('VRCX_logResourceLoad', 'logResourceLoad', bool(false)),
    general('VRCX_autoLoginDelayEnabled', 'autoLoginDelayEnabled', bool(false)),
    general('VRCX_autoLoginDelaySeconds', 'autoLoginDelaySeconds', int(0)),
    general('VRCX_autoStateChangeEnabled', 'autoStateChangeEnabled', bool(false)),
    general('VRCX_autoStateChangeAloneStatus', 'autoStateChangeAloneStatus', str('join me')),
    general('VRCX_autoStateChangeCompanyStatus', 'autoStateChangeCompanyStatus', str('busy')),
    general('VRCX_autoStateChangeInstanceTypes', 'autoStateChangeInstanceTypes', json('[]'), { wholeValue: true }),
    general('VRCX_autoStateChangeNoFriends', 'autoStateChangeNoFriends', bool(false)),
    general('VRCX_autoStateChangeAloneDescEnabled', 'autoStateChangeAloneDescEnabled', bool(false)),
    general('VRCX_autoStateChangeAloneDesc', 'autoStateChangeAloneDesc', str('')),
    general('VRCX_autoStateChangeCompanyDescEnabled', 'autoStateChangeCompanyDescEnabled', bool(false)),
    general('VRCX_autoStateChangeCompanyDesc', 'autoStateChangeCompanyDesc', str('')),
    general('VRCX_autoStateChangeGroups', 'autoStateChangeGroups', json('[]'), { wholeValue: true }),
    general('VRCX_autoAcceptInviteRequests', 'autoAcceptInviteRequests', str('Off')),
    general('VRCX_autoAcceptInviteGroups', 'autoAcceptInviteGroups', json('[]'), { wholeValue: true }),
    general('VRCX_autoAcceptInviteStatuses', 'autoAcceptInviteStatuses', json('[]'), { wholeValue: true }),
    general('VRCX_recentActionCooldownEnabled', 'recentActionCooldownEnabled', bool(false)),
    general('VRCX_recentActionCooldownMinutes', 'recentActionCooldownMinutes', int(60)),
    general('VRCX_autoDeclineFriendRequests', 'autoDeclineFriendRequests', bool(false)),

    // initAppearanceSettings, and getThemeMode, which it awaits first
    appearance('VRCX_ThemeMode', ['themeMode', 'isDarkMode'], str('system'), {
        apply: 'themeMode',
        effect: 'changeAppThemeStyle (restyles the page)',
        clientReload: true
    }),
    appearance('VRCX_appLanguage', 'appLanguage', str(null, "unset: 'en' in memory, not stored"), {
        apply: 'appLanguage',
        effect: 'changeAppLanguage: loads the locale, vrStore.updateVRConfigVars',
        clientReload: true
    }),
    appearance('VRCX_displayVRCProfileThemes', 'displayVRCProfileThemes', bool(true)),
    appearance('VRCX_displayVRCProfileBackgrounds', 'displayVRCProfileBackgrounds', bool(false)),
    appearance('VRCX_profileBackgroundOpacity', 'profileBackgroundOpacity', float(0.5)),
    appearance('VRCX_displayVRCProfileCosmetics', 'displayVRCProfileCosmetics', bool(false)),
    appearance('VRCX_hideNicknames', 'hideNicknames', bool(false)),
    appearance('VRCX_showInstanceIdInLocation', 'showInstanceIdInLocation', bool(false)),
    appearance('VRCX_isAgeGatedInstancesVisible', 'isAgeGatedInstancesVisible', bool(true)),
    appearance('VRCX_isClosedInstancesVisible', 'isClosedInstancesVisible', bool(true)),
    appearance('VRCX_sortFavorites', 'sortFavorites', bool(true)),
    appearance('VRCX_instanceUsersSortAlphabetical', 'instanceUsersSortAlphabetical', bool(false)),
    appearance('VRCX_tablePageSize', 'tablePageSize', int(20, 'clampInt(value, 1, MAX_TABLE_PAGE_SIZE)'), {
        apply: 'tablePageSize'
    }),
    appearance('VRCX_tablePageSizes', 'tablePageSizes', json('DEFAULT_TABLE_PAGE_SIZES', 'normalizeTablePageSizes')),
    appearance('VRCX_dtHour12', 'dtHour12', bool(false)),
    appearance('VRCX_dtIsoFormat', 'dtIsoFormat', bool(false)),
    appearance('VRCX_weekStartsOn', 'weekStartsOn', int(1, 'one of 0, 1, 6, else 1')),
    appearance(
        'VRCX_sidebarSortMethods',
        ['sidebarSortMethods', 'sidebarSortMethod1', 'sidebarSortMethod2', 'sidebarSortMethod3'],
        json(
            "['Sort Private to Bottom', 'Sort by Time in Instance', 'Sort by Last Active']",
            'the array, then its three elements when its length is 3'
        )
    ),
    appearance('VRCX_navPanelWidth', 'navWidth', int(240, 'clampInt(value, 64, 480)')),
    appearance('VRCX_sidebarGroupByInstance', 'isSidebarGroupByInstance', bool(true)),
    appearance('VRCX_hideFriendsInSameInstance', 'isHideFriendsInSameInstance', bool(false)),
    appearance('VRCX_showStatusInsteadOfPrivate', 'isShowStatusInsteadOfPrivate', bool(false)),
    appearance('VRCX_sameInstanceAboveFavorites', 'isSameInstanceAboveFavorites', bool(false)),
    appearance('VRCX_sidebarDivideByFriendGroup', 'isSidebarDivideByFriendGroup', bool(true)),
    appearance('VRCX_sidebarFavoriteGroups', 'sidebarFavoriteGroups', json('[]'), { wholeValue: true }),
    appearance('VRCX_sidebarFavoriteGroupOrder', 'sidebarFavoriteGroupOrder', json('[]')),
    appearance('VRCX_sidebarCosmetics', 'sidebarCosmetics', bool(false)),
    appearance('VRCX_hideUserNotes', 'hideUserNotes', bool(false)),
    appearance('VRCX_hideUserMemos', 'hideUserMemos', bool(false)),
    appearance('VRCX_hideUnfriends', 'hideUnfriends', bool(false)),
    appearance('VRCX_randomUserColours', 'randomUserColours', bool(false)),
    appearance(
        'VRCX_tableDensity',
        'tableDensity',
        str(null, 'normalizeTableDensity; unset: from VRCX_compactTableMode'),
        {
            apply: 'tableDensity',
            effect: 'applyTableDensity (restyles the page)',
            clientReload: true
        }
    ),
    appearance('VRCX_compactTableMode', 'tableDensity', bool(false), {
        apply: 'tableDensity',
        effect: 'read only while VRCX_tableDensity is unset'
    }),
    appearance(
        'VRCX_trustColor',
        'trustColor',
        json('TRUST_COLOR_DEFAULTS', 'ignored: the field is set to the defaults'),
        {
            apply: 'trustColor',
            effect: 'updateTrustColorClasses',
            resetAtStart: true,
            clientReload: true
        }
    ),
    appearance('VRCX_notificationIconDot', 'notificationIconDot', bool(true), {
        effect: 'uiStore.updateTrayIconNotify'
    }),
    appearance('VRCX_navIsCollapsed', 'isNavCollapsed', bool(false)),
    appearance('VRCX_dataTableStriped', 'isDataTableStriped', bool(false)),
    appearance('VRCX_accessibleStatusIndicators', 'accessibleStatusIndicators', bool(false), {
        effect: 'applyAccessibleStatusClass (restyles the page)',
        clientReload: true
    }),
    appearance('VRCX_showNewDashboardButton', 'showNewDashboardButton', bool(true)),
    appearance('VRCX_fontFamily', 'appFontFamily', str('APP_FONT_DEFAULT_KEY', 'normalizeAppFontFamily'), {
        apply: 'appFont',
        effect: 'applyAppFontFamily (restyles the page)',
        clientReload: true
    }),
    appearance('VRCX_customFontFamily', 'customFontFamily', str('', "value || ''"), {
        apply: 'appFont',
        effect: 'applyAppFontFamily (restyles the page)',
        clientReload: true
    }),
    appearance('VRCX_cjkFontPack', 'appCjkFontPack', str('APP_CJK_FONT_PACK_DEFAULT_KEY', 'normalizeAppCjkFontPack'), {
        effect: 'applyAppCjkFontPack (restyles the page)',
        clientReload: true
    }),
    appearance('VRCX_lastDarkTheme', 'lastDarkTheme', str('fallbackDarkTheme', 'resolveLastDarkTheme')),

    // initAdvancedSettings
    advanced('VRCX_bioLanguage', 'bioLanguage', str(null, "one of languageCodes, else 'en'")),
    advanced('VRCX_relaunchVRChatAfterCrash', 'relaunchVRChatAfterCrash', bool(false)),
    advanced('VRCX_vrcQuitFix', 'vrcQuitFix', bool(true)),
    advanced('VRCX_autoSweepVRChatCache', 'autoSweepVRChatCache', bool(false)),
    advanced('VRCX_selfInviteOverride', 'selfInviteOverride', bool(false)),
    advanced('VRCX_saveInstancePrints', 'saveInstancePrints', bool(false)),
    advanced('VRCX_cropInstancePrints', 'cropInstancePrints', bool(false), { effect: 'cropPrintsChanged' }),
    advanced('VRCX_saveInstanceStickers', 'saveInstanceStickers', bool(false)),
    advanced('VRCX_avatarRemoteDatabase', 'avatarRemoteDatabase', bool(true)),
    advanced('VRCX_enableAppLauncher', 'enableAppLauncher', bool(true), { effect: APP_LAUNCHER }),
    advanced('VRCX_enableAppLauncherAutoClose', 'enableAppLauncherAutoClose', bool(true), { effect: APP_LAUNCHER }),
    advanced('VRCX_enableAppLauncherRunProcessOnce', 'enableAppLauncherRunProcessOnce', bool(true), {
        effect: APP_LAUNCHER
    }),
    advanced('VRCX_screenshotHelper', 'screenshotHelper', bool(true)),
    advanced('VRCX_screenshotHelperModifyFilename', 'screenshotHelperModifyFilename', bool(false)),
    advanced('VRCX_screenshotHelperCopyToClipboard', 'screenshotHelperCopyToClipboard', bool(false)),
    advanced('VRCX_youtubeAPI', 'youTubeApi', bool(false)),
    advanced('VRCX_youtubeAPIKey', 'youTubeApiKey', str('')),
    advanced('VRCX_translationAPI', 'translationApi', bool(false)),
    advanced('VRCX_translationAPIKey', 'translationApiKey', str('')),
    advanced('VRCX_translationAPIType', 'translationApiType', str('google')),
    advanced('VRCX_translationAPIEndpoint', 'translationApiEndpoint', str('')),
    advanced('VRCX_translationAPIModel', 'translationApiModel', str('')),
    advanced('VRCX_translationAPIPrompt', 'translationApiPrompt', str('')),
    advanced('VRCX_progressPie', 'progressPie', bool(false)),
    advanced('VRCX_progressPieFilter', 'progressPieFilter', bool(true)),
    advanced('VRCX_showConfirmationOnSwitchAvatar', 'showConfirmationOnSwitchAvatar', bool(false)),
    advanced('VRCX_gameLogDisabled', 'gameLogDisabled', bool(false)),
    advanced('VRCX_avatarAutoCleanup', 'avatarAutoCleanup', str('Off')),
    advanced('VRCX_userGeneratedContentPath', 'ugcFolderPath', str('')),
    advanced('VRCX_autoDeleteOldPrints', 'autoDeleteOldPrints', bool(false)),
    advanced('VRCX_notificationOpacity', 'notificationOpacity', float(100)),
    advanced('VRCX_saveInstanceEmoji', 'saveInstanceEmoji', bool(false)),
    advanced('VRCX_vrcRegistryAutoBackup', 'vrcRegistryAutoBackup', bool(true)),
    advanced('VRCX_vrcRegistryAskRestore', 'vrcRegistryAskRestore', bool(true)),
    advanced('VRCX_SentryEnabled', 'sentryErrorReporting', str('', "value === 'true'")),

    // initNotificationsSettings, with initSharedFeedFilters
    notifications('VRCX_overlayToast', 'overlayToast', str('Game Running')),
    notifications('VRCX_overlayNotifications', 'overlayNotifications', bool(true)),
    notifications('openVR', 'openVR', bool(false)),
    notifications('VRCX_startWithSteamVR', 'startWithSteamVR', bool(false), {
        effect: 'AppApi.SetStartupSteamVR (native, on the desktop; the initialiser also runs it at every start)'
    }),
    notifications('VRCX_xsNotifications', 'xsNotifications', bool(true)),
    notifications('VRCX_ovrtHudNotifications', 'ovrtHudNotifications', bool(true)),
    notifications('VRCX_ovrtWristNotifications', 'ovrtWristNotifications', bool(false)),
    notifications('VRCX_imageNotifications', 'imageNotifications', bool(true)),
    notifications('VRCX_desktopToast', 'desktopToast', str('Never')),
    notifications('VRCX_afkDesktopToast', 'afkDesktopToast', bool(false)),
    notifications('VRCX_persistentInviteToast', 'persistentInviteToast', bool(false)),
    notifications('VRCX_notificationAlarmSound', 'notificationAlarmSound', str(''), {
        effect: 'drops the loaded alarm audio (stopNotificationAlarm)'
    }),
    notifications('VRCX_notificationAlarmVolume', 'notificationAlarmVolume', int(100)),
    notifications('VRCX_notificationAlarmRepeat', 'notificationAlarmRepeat', bool(false)),
    notifications('VRCX_notificationTTS', 'notificationTTS', str('Never')),
    notifications('VRCX_notificationTTSNickName', 'notificationTTSNickName', bool(false)),
    notifications('VRCX_inventoryBundleNotifications', 'inventoryBundleNotifications', bool(true), {
        effect: 'the notification store watcher runs checkInventoryBundles (a VRChat request) when turned on'
    }),
    notifications('VRCX_freeStoreItemNotifications', 'freeStoreItemNotifications', bool(true), {
        effect: 'the notification store watcher runs checkFreeStoreItems (a VRChat request) when turned on'
    }),
    notifications(
        'sharedFeedFilters',
        'sharedFeedFilters',
        json('sharedFeedFiltersDefaults', 'initSharedFeedFilters'),
        {
            apply: 'sharedFeedFilters',
            wholeValue: true
        }
    ),
    notifications('VRCX_notificationTTSVoice', 'notificationTTSVoice', str('0', 'Number(value)')),
    notifications('VRCX_notificationPosition', 'notificationPosition', str('topCenter'), {
        effect: 'vrStore.updateVRConfigVars'
    }),
    notifications('VRCX_notificationTimeout', 'notificationTimeout', str('3000', 'Number(value)')),

    // initDiscordPresenceSettings
    discord('discordActive', bool(false)),
    discord('discordInstance', bool(true)),
    discord('discordHideInvite', bool(true)),
    discord('discordJoinButton', bool(false)),
    discord('discordHideImage', bool(false)),
    discord('discordShowPlatform', bool(true)),
    discord('discordWorldIntegration', bool(true)),
    discord('discordWorldNameAsDiscordStatus', bool(false)),
    discord('discordMediaImage', bool(false)),

    // initWristOverlaySettings
    wrist('VRCX_overlayWrist', 'overlayWrist', bool(false)),
    wrist('VRCX_hidePrivateFromFeed', 'hidePrivateFromFeed', bool(false), { effect: 'sharedFeed.loadSharedFeed' }),
    wrist('openVRAlways', 'openVRAlways', bool(false)),
    wrist('VRCX_overlaybutton', 'overlaybutton', bool(false)),
    wrist('VRCX_overlayHand', 'overlayHand', int(0, 'String(value)')),
    wrist('VRCX_vrBackgroundEnabled', 'vrBackgroundEnabled', bool(false)),
    wrist('VRCX_minimalFeed', 'minimalFeed', bool(true)),
    wrist('VRCX_hideDevicesFromFeed', 'hideDevicesFromFeed', bool(false)),
    wrist('VRCX_vrOverlayCpuUsage', 'vrOverlayCpuUsage', bool(false)),
    wrist('VRCX_hideUptimeFromFeed', 'hideUptimeFromFeed', bool(false)),
    wrist('VRCX_pcUptimeOnFeed', 'pcUptimeOnFeed', bool(false)),

    // initTrayDotSettings
    row('trayDotSettings', 'VRCX_trayDotRules', 'rules', json('null', 'normalizeTrayDotRules'), {
        effect: 'the ui store watcher runs updateTrayIconNotify',
        wholeValue: true
    }),

    // The photon store's init, for the Settings page's photon options
    row('photon', 'VRCX_PhotonEventOverlay', 'photonEventOverlay', bool(false)),
    row('photon', 'VRCX_PhotonEventOverlayFilter', 'photonEventOverlayFilter', str('Everyone')),
    row('photon', 'VRCX_photonEventTypeOverlayFilter', 'photonEventTableTypeOverlayFilter', json('[]')),
    row('photon', 'VRCX_TimeoutHudOverlay', 'timeoutHudOverlay', bool(false)),
    row('photon', 'VRCX_TimeoutHudOverlayFilter', 'timeoutHudOverlayFilter', str('Everyone')),
    // Their store fields are computed refs whose setters write the key again, so the apply sets the state.
    row('photon', 'VRCX_photonLobbyTimeoutThreshold', 'photonLobbyTimeoutThreshold', int(6000), {
        apply: 'photonTimeouts'
    }),
    row('photon', 'VRCX_photonOverlayMessageTimeout', 'photonOverlayMessageTimeout', str('6000', 'Number(value)'), {
        apply: 'photonTimeouts'
    }),
    row('photon', 'VRCX_photonEventTypeFilter', 'photonEventTableTypeFilter', json('[]'), {
        apply: 'photonEventTypeFilter',
        effect: 'the type filter of photonEventTable and photonEventTablePrevious'
    }),
    row(
        'photon',
        'VRCX_chatboxUserBlacklist',
        'chatboxUserBlacklist',
        str(null, "a Map of JSON.parse(value || '{}')"),
        {
            apply: 'chatboxBlacklists',
            wholeValue: true
        }
    ),
    row(
        'photon',
        'VRCX_chatboxBlacklist',
        'chatboxBlacklist',
        str(null, 'JSON.parse(value), kept only when an array'),
        {
            apply: 'chatboxBlacklists',
            wholeValue: true
        }
    ),

    // initAvatarProviderState
    row(
        'avatarProvider',
        'VRCX_avatarRemoteDatabaseProviderList',
        ['avatarRemoteDatabaseProviderList', 'avatarRemoteDatabaseProvider'],
        json(
            '[ "https://api.avtrdb.com/v3/avatar/search/vrcx" ]',
            'old provider URLs replaced; the provider is the first entry'
        ),
        { apply: 'avatarProviders', wholeValue: true }
    ),

    // initTempAutoAcceptSettings: the server switches the temporary auto-accept list off after this many hours
    row(
        'tempAutoAcceptSettings',
        'VRCXHeadless_tempAutoAcceptHours',
        'hours',
        int(12, 'clamped to TEMP_AUTO_ACCEPT_HOURS_MIN..TEMP_AUTO_ACCEPT_HOURS_MAX')
    ),

    // Fields outside the settings stores that drive the server's own work
    row('vrcx', 'VRCX_clearVRCXCacheFrequency', 'clearVRCXCacheFrequency', int(172800), {
        effect: 'updateLoopStore.setNextClearVRCXCacheCheck(value / 2)'
    }),
    row(
        'vrcx',
        'VRCX_maxTableSize_v2',
        'maxTableSize',
        int('DEFAULT_MAX_TABLE_SIZE', 'clamped to TABLE_MAX_SIZE_MIN..TABLE_MAX_SIZE_MAX'),
        {
            effect: 'database.setMaxTableSize'
        }
    ),
    row(
        'vrcx',
        'VRCX_searchLimit',
        'searchLimit',
        int('DEFAULT_SEARCH_LIMIT', 'clamped to SEARCH_LIMIT_MIN..SEARCH_LIMIT_MAX'),
        {
            effect: 'database.setSearchTableSize'
        }
    ),
    row(
        'vrcxUpdater',
        'VRCX_autoUpdateVRCX',
        'autoUpdateVRCX',
        str('Auto Download', "'Auto Install' reads as 'Auto Download'; 'Off' where there is no updater"),
        {
            apply: 'autoUpdateVRCX'
        }
    )
];

const ARRAY: SettingsShape = { kind: 'array' };

/**
 * The shape of each JSON value upstream uses without checking, by key: a
 * client writing `{}` where an array belongs would make the server's
 * `getFriendsSortFunction` throw, and `[]` for the feed filters would make
 * `playFilteredNoty` throw for every notification. `VRCX_trayDotRules` has
 * none: `normalizeTrayDotRules` takes anything.
 */
const SHAPES: Readonly<Record<string, SettingsShape>> = {
    VRCX_localFavoriteFriendsGroups: ARRAY,
    VRCX_autoStateChangeInstanceTypes: ARRAY,
    VRCX_autoStateChangeGroups: ARRAY,
    VRCX_autoAcceptInviteGroups: ARRAY,
    VRCX_autoAcceptInviteStatuses: ARRAY,
    VRCX_tablePageSizes: ARRAY,
    VRCX_sidebarSortMethods: ARRAY,
    VRCX_sidebarFavoriteGroups: ARRAY,
    VRCX_sidebarFavoriteGroupOrder: ARRAY,
    VRCX_photonEventTypeOverlayFilter: ARRAY,
    VRCX_photonEventTypeFilter: ARRAY,
    VRCX_avatarRemoteDatabaseProviderList: ARRAY,
    VRCX_chatboxBlacklist: ARRAY,
    VRCX_trustColor: { kind: 'object' },
    VRCX_chatboxUserBlacklist: { kind: 'object' },
    sharedFeedFilters: { kind: 'object', keys: ['noty', 'wrist'] }
};

for (const entry of SETTINGS_KEYS) {
    const shape = SHAPES[entry.key];
    if (shape !== undefined) {
        entry.shape = shape;
    }
}

/** JSON rows with no shape, because upstream normalises whatever it reads. */
export const SETTINGS_SHAPELESS_JSON: readonly string[] = ['VRCX_trayDotRules'];

/**
 * Stored config keys that are not settings to apply from outside, and why. A
 * key ending in `*` covers every key with that prefix. Every key upstream
 * stores is in the table, here, or in {@link SETTINGS_NEEDS_RESTART}.
 */
export const SETTINGS_KEY_EXCLUSIONS: Readonly<Record<string, string>> = {
    VRCX_StartAsMinimizedState: 'VRCXStorage: machine-local window state',
    VRCX_CloseToTray: 'VRCXStorage; the config copy is an old location the initialiser moves there and removes',
    VRCX_DisableGpuAcceleration: 'VRCXStorage: machine-local',
    VRCX_DisableVrOverlayGpuAcceleration: 'VRCXStorage: machine-local',
    VRCX_queueReadyAlarm: 'old key: the sharedFeedFilters migration reads it once and removes it',
    enablePrimaryPassword: 'clients always read it as off from the server, and the server never uses it',
    VRCX_branch: "every process rewrites it at start from its own version, so it is not a person's choice",
    VRCX_navWidth: 'old key: the appearance initialiser removes it at every start',
    'orderFriendGroup*': 'old sidebar sort keys: merged into VRCX_sidebarSortMethods once and removed',
    orderFriendsGroupStatus: 'old sidebar sort key: merged into VRCX_sidebarSortMethods once and removed',
    VRCX_avatarRemoteDatabaseProvider: 'old key: moved into VRCX_avatarRemoteDatabaseProviderList once and removed',
    VRCX_photonLoggingEnabled: 'written (always true) by its toggle and never read',

    // Read where it is used, with no store field: the next use reads the new value.
    vrcLaunchPathOverride: 'read by launchGame at each launch',
    launchArguments: 'read by launchGame at each launch',

    // Not a setting: per install, per process or per account, or data the app keeps.
    VRCX_id: 'an install id, written once when unset',
    VRCX_databaseVersion: "the schema version; the server's",
    VRCX_lastVRCXVersion: "every process writes its own version once it has shown that version's notes",
    lastUserLoggedIn: 'the last account signed in',
    savedCredentials: 'saved logins; the server merges a client write into its copy',
    'VRCX_currentUserGroups_*': "the account's groups, fetched at sign-in",
    'VRCX_failedFreeListingIds_*': 'data: free store listings that failed',
    'VRCX_friendNumber_*': 'data: friend numbering',
    'VRCX_friendOrder_*': 'data: friend order',
    'VRCX_lastStoreTime_*': 'data: last store check',
    'VRCX_lastAvatarCleanupDate_*': 'data: last avatar feed clean-up',
    'friendLogInit_*': 'data: friend log initialised for an account',
    VRCX_VRChatRegistryBackups: 'data: registry backups',
    VRCX_VRChatRegistryLastBackupDate: 'data: registry backup date',
    VRCX_VRChatRegistryLastRestoreCheck: 'data: registry restore check',
    VRCX_lastGameOfflineAt: 'data: game state',
    VRCX_lastGameSessionMs: 'data: game state',
    isGameNoVR: 'data: game state',
    VRCX_hideYoutubeBotErrorPrompt: 'a dismissed prompt',
    VRCX_onboarding_welcome_seen: 'a dismissed prompt',
    VRCX_tempAutoAccept: 'data: the temporary auto-accept list',
    VRCX_statusPresets: 'data: saved status presets',
    VRCX_currentInstanceSnapshot: 'data: the last current-instance snapshot',
    'VRCX_Headless_changelogSeen*': 'a dismissed prompt: the change log last seen',
    VRCX_forkUpdateRepo: "the desktop updater's repository; the server refuses client writes unless allowed",

    // A view's own state, read by a view or a store when it loads; the next load reads the new value.
    VRCX_feedTableFilters: 'view state',
    VRCX_feedTableVIPFilter: 'view state',
    VRCX_feedTableExcludedUsers: 'view state',
    VRCX_friendLogTableFilters: 'view state',
    VRCX_gameLogTableFilters: 'view state',
    VRCX_gameLogTableVIPFilter: 'view state',
    VRCX_gameLogViewMode: 'view state',
    VRCX_notificationTableFilters: 'view state',
    VRCX_playerModerationTableFilters: 'view state',
    'VRCX_FriendLocation*': 'view state',
    'VRCX_InstanceActivity*': 'view state',
    'VRCX_MutualGraph*': 'view state',
    'VRCX_MyAvatars*': 'view state',
    'VRCX_Favorites*': 'view state: card spacing',
    VRCX_toolsCategoryCollapsed: 'view state',
    VRCX_groupCalendarShowFeaturedEvents: 'view state',
    VRCX_imageCropAutoResize: 'view state',
    'VRCX_isFriendsGroup*': 'view state: sidebar groups open or closed',
    VRCX_sidebarGroupByInstanceCollapsed: 'view state',
    'VRCX_overlapExclude*': 'view state',
    'VRCX_activitySelf*': 'view state',
    'VRCX_statusBar*': 'view state',
    VRCX_showVrcEmojis: 'view state: the gallery tab',
    VRCX_showVrcStickers: 'view state: the gallery tab',
    'instanceDialog*': 'view state: the last new-instance choices',
    instanceRegion: 'view state: the last new-instance choice',
    inviteGroupLastGroup: 'view state',
    launchAsDesktop: 'view state: the launch dialog',
    'vrcx:table:*': 'view state: table columns and sizes',
    'reka:*': 'view state: panel layouts'
};

/**
 * Settings that cannot be applied from outside while the process runs; a
 * change takes effect at its next start.
 */
export const SETTINGS_NEEDS_RESTART: Readonly<Record<string, string>> = {
    VRCX_enableCustomEndpoint:
        "which VRChat endpoint the login form uses: the auth store reads it at init, and changing the server's endpoint under a live session is not safe"
};

/** The rows by lowercased key, as `configRepository` stores keys. */
export const SETTINGS_KEYS_BY_KEY: ReadonlyMap<string, SettingsKeyRow> = new Map(
    SETTINGS_KEYS.map((entry) => [entry.key.toLowerCase(), entry])
);
