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
 * - A row whose effect acts on the machine (start-up registration, the app launcher, Discord, the VR overlay, the tray)
 *   has its field assigned and nothing else. The start-up registrations follow at this desktop's next start, when
 *   upstream's initialisers call `AppApi.SetStartup` and `SetStartupSteamVR` with the stored setting; the others read
 *   the field when they next act.
 * - A key not in the table changes no field.
 */
import { SETTINGS_KEYS_BY_KEY, type SettingsKeyRow } from '../../shared/protocol/settings-keys.ts';
import { applySetting, type SettingsApplyContext, type SettingsStores } from '../../shared/settings/apply.ts';
import { withConfigWritesMuted } from './config-repository.ts';
import { UPSTREAM_SETTINGS_HELPERS } from './settings-helpers.ts';

export type LiveStores = SettingsStores & {
    friend?: { updateLocalFavoriteFriends(): unknown };
};

type ClientEffect = (stores: LiveStores) => unknown;

/**
 * The effects a client runs after assigning the field, by lowercased key:
 * only those that change this page's own state. An effect that acts on the
 * machine (Discord, the VR overlay, the tray, start-up registration) belongs
 * to the device where the person made the change.
 */
const CLIENT_EFFECTS: Record<string, ClientEffect> = {
    vrcx_localfavoritefriendsgroups: (stores) => stores.friend?.updateLocalFavoriteFriends()
};

export const CLIENT_EFFECT_KEYS: readonly string[] = Object.keys(CLIENT_EFFECTS);

const DISCORD = 'acts on the machine: Discord presence updates at its next change on this device';

/** Each row with an effect a client does not run when the change came from elsewhere, and why. */
export const EFFECTS_NOT_ON_CLIENT: Readonly<Record<string, string>> = {
    vrcx_notificationicondot: 'acts on the machine: the tray icon updates at its next change on this device',
    vrcx_notificationposition: 'acts on the machine: the VR overlay reads the field when it next updates',
    vrcx_hideprivatefromfeed: 'acts on the machine: the wrist feed reads the field when it is next rebuilt',
    discordactive: DISCORD,
    discordinstance: DISCORD,
    discordhideinvite: DISCORD,
    discordjoinbutton: DISCORD,
    discordhideimage: DISCORD,
    discordshowplatform: DISCORD,
    discordworldintegration: DISCORD,
    discordworldnameasdiscordstatus: DISCORD,
    discordmediaimage: DISCORD,
    vrcx_startatwindowsstartup:
        "native: the general initialiser calls AppApi.SetStartup with it at this desktop's next start",
    vrcx_startwithsteamvr:
        "native: the notifications initialiser calls AppApi.SetStartupSteamVR with it at this desktop's next start",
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
            await withConfigWritesMuted(row.key, async () => {
                await applySetting(row, stored, context);
                await CLIENT_EFFECTS[row.key.toLowerCase()]?.(stores);
            });
            return 'applied';
        }
    };
}

/** This page's stores, as `createGlobalStores()` names them, with the fork's own settings stores. */
async function pageStores(): Promise<LiveStores> {
    const [{ createGlobalStores }, { useTrayDotSettingsStore }, { useTempAutoAcceptSettingsStore }] = await Promise.all(
        [
            import('../../vrcx/src/stores/index.js'),
            import('../../vrcx/src/stores/settings/trayDot.js'),
            import('../../vrcx/src/stores/settings/tempAutoAccept.js')
        ]
    );
    return {
        ...createGlobalStores(),
        trayDotSettings: useTrayDotSettingsStore(),
        tempAutoAcceptSettings: useTempAutoAcceptSettingsStore()
    } as LiveStores;
}

/** The live settings of this page, reading through its own config repository. */
export const settingsLive = createSettingsLive({
    stores: pageStores,
    read: async (key) => {
        const { default: configRepository } = await import('../../vrcx/src/services/config.js');
        return (await configRepository.getString(key, null)) ?? null;
    }
});
