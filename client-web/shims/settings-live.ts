/**
 * Applies a setting another device changed to this client's own stores, live
 * (both clients). The `config` message, or the current value a refused
 * whole-value write came back with, is parsed with the key's row in
 * `shared/protocol/settings-keys.ts` and assigned as the store's initialiser
 * would (`shared/settings/apply.ts`), with this client's config writes muted
 * so nothing echoes back. Then the row's effect runs where it is this page's
 * own work.
 *
 * - A row marked `clientReload` restyles or reloads the page (the theme, the language, the fonts): it cannot be run from
 *   outside, so the caller prompts.
 * - A row whose effect is native (start-up registration, the app launcher) has its field assigned and nothing else: the
 *   native call belongs to the machine that made the change, and this desktop reconciles at its next start.
 * - A key not in the table changes no field.
 */
import { SETTINGS_KEYS_BY_KEY, type SettingsKeyRow } from '../../shared/protocol/settings-keys.ts';
import { applySetting, type SettingsApplyContext, type SettingsStores } from '../../shared/settings/apply.ts';
import { withConfigWritesMuted } from './config-repository.ts';
import { UPSTREAM_SETTINGS_HELPERS } from './settings-helpers.ts';

export type LiveStores = SettingsStores & {
    friend?: { updateLocalFavoriteFriends(): unknown };
    ui?: { updateTrayIconNotify(force?: boolean): unknown };
    vr?: { updateVRConfigVars(): unknown };
    sharedFeed?: { loadSharedFeed(): unknown };
};

type ClientEffect = (stores: LiveStores) => unknown;

const saveDiscordOption: ClientEffect = (stores) => stores.discordPresenceSettings?.saveDiscordOption?.();

/** The effects a client runs after assigning the field, by lowercased key. */
const CLIENT_EFFECTS: Record<string, ClientEffect> = {
    vrcx_localfavoritefriendsgroups: (stores) => stores.friend?.updateLocalFavoriteFriends(),
    vrcx_notificationicondot: (stores) => stores.ui?.updateTrayIconNotify(),
    vrcx_notificationposition: (stores) => stores.vr?.updateVRConfigVars(),
    vrcx_hideprivatefromfeed: (stores) => stores.sharedFeed?.loadSharedFeed(),
    discordactive: saveDiscordOption,
    discordinstance: saveDiscordOption,
    discordhideinvite: saveDiscordOption,
    discordjoinbutton: saveDiscordOption,
    discordhideimage: saveDiscordOption,
    discordshowplatform: saveDiscordOption,
    discordworldintegration: saveDiscordOption,
    discordworldnameasdiscordstatus: saveDiscordOption,
    discordmediaimage: saveDiscordOption
};

export const CLIENT_EFFECT_KEYS: readonly string[] = Object.keys(CLIENT_EFFECTS);

/** Each row with an effect a client does not run when the change came from elsewhere, and why. */
export const EFFECTS_NOT_ON_CLIENT: Readonly<Record<string, string>> = {
    vrcx_startatwindowsstartup: 'native: registers the machine that made the change, not this one',
    vrcx_startwithsteamvr: 'native: registers the machine that made the change, not this one',
    vrcx_enableapplauncher: 'native: the app launcher reads the field when it next runs',
    vrcx_enableapplauncherautoclose: 'native: the app launcher reads the field when it next runs',
    vrcx_enableapplauncherrunprocessonce: 'native: the app launcher reads the field when it next runs',
    vrcx_compacttablemode: 'read only while VRCX_tableDensity is unset; no effect of its own',
    vrcx_cropinstanceprints: 'crops prints this machine saves from now on; reads the field',
    vrcx_notificationalarmsound: 'the next alarm loads the sound the field names',
    vrcx_inventorybundlenotifications: "upstream's notification store watcher runs the check once the field changes",
    vrcx_freestoreitemnotifications: "upstream's notification store watcher runs the check once the field changes",
    vrcx_traydotrules: "the ui store's watcher on the rules updates the tray icon",
    vrcx_photoneventtypefilter: 'the apply function sets the tables’ filters itself',
    vrcx_clearvrcxcachefrequency: "the server's update loop clears the cache; a client's does not",
    vrcx_maxtablesize_v2: "the server's database applies the table limits",
    vrcx_searchlimit: "the server's database applies the table limits"
};

/** The string a `config` message's value was stored as: the inverse of its getter. */
export function storedFormOfValue(value: unknown): string | null {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (typeof value === 'number') {
        return String(value);
    }
    return JSON.stringify(value);
}

export type SettingsLive = {
    /**
     * @param value The value as a `config` message or a refusal carries it; `undefined` when it was left out
     * @returns `'applied'`, `'reload'` for a row whose effect needs the page reloaded, `'none'` for a key outside the
     *   table
     */
    apply(key: string, removed: boolean, value: unknown): Promise<'applied' | 'reload' | 'none'>;
};

export function createSettingsLive(deps: {
    stores: () => Promise<LiveStores> | LiveStores;
    /** A stored config value: the cache's, or the server's when the message left it out. */
    read: (key: string) => Promise<string | null>;
}): SettingsLive {
    return {
        async apply(key, removed, value) {
            const row: SettingsKeyRow | undefined = SETTINGS_KEYS_BY_KEY.get(key.toLowerCase());
            if (row === undefined) {
                return 'none';
            }
            if (row.clientReload) {
                return 'reload';
            }
            const stores = await deps.stores();
            const stored = removed ? null : value === undefined ? await deps.read(row.key) : storedFormOfValue(value);
            const context: SettingsApplyContext = { stores, helpers: UPSTREAM_SETTINGS_HELPERS, read: deps.read };
            await withConfigWritesMuted(async () => {
                await applySetting(row, stored, context);
                await CLIENT_EFFECTS[row.key.toLowerCase()]?.(stores);
            });
            return 'applied';
        }
    };
}

/** This page's stores, as `createGlobalStores()` names them, with the tray-dot rules. */
async function pageStores(): Promise<LiveStores> {
    const [{ createGlobalStores }, { useTrayDotSettingsStore }] = await Promise.all([
        import('../../vrcx/src/stores/index.js'),
        import('../../vrcx/src/stores/settings/trayDot.js')
    ]);
    return { ...createGlobalStores(), trayDotSettings: useTrayDotSettingsStore() } as LiveStores;
}

/** The live settings of this page, reading through its own config repository. */
export const settingsLive = createSettingsLive({
    stores: pageStores,
    read: async (key) => {
        const { default: configRepository } = await import('../../vrcx/src/services/config.js');
        return (await configRepository.getString(key, null)) ?? null;
    }
});
