/**
 * Applies a client's committed settings write to the server's own stores.
 *
 * A setting changes as an ordinary config write. Once a client's write has
 * committed and changed the stored value (`db/config-versions.ts`), its row in
 * `shared/protocol/settings-keys.ts` says which fields of the server's stores
 * the key feeds; `shared/settings/apply.ts` assigns them as the initialiser
 * does, and this module runs the row's effect where it is the server's work.
 * A key not in the table changes no field. The server's own writes are not
 * applied: its stores made them.
 *
 * Effects the server does not run, and why, are in {@link EFFECTS_NOT_ON_SERVER}:
 * native calls belong to the desktop that made the change, and page restyles to
 * clients. Upstream's own watchers run by themselves once a field changes (the
 * inventory and free-store checks); `server/test/contract/settings-watchers.test.ts`
 * lists each.
 */
import { database } from '../../../vrcx-patched/src/services/database/index.js';
import { SETTINGS_KEYS_BY_KEY } from '../../../shared/protocol/settings-keys.ts';
import { applySetting, type SettingsApplyContext, type SettingsStores } from '../../../shared/settings/apply.ts';
import { UPSTREAM_SETTINGS_HELPERS } from '../../../client-web/shims/settings-helpers.ts';
import type { CommittedConfigWrite } from '../config-sync.ts';
import type {
    SaveDiscordOption,
    SetNextClearVRCXCacheCheck,
    UpdateLocalFavoriteFriends
} from '../upstream/settings.d.ts';

/** The stores the effects reach beyond the settings stores. */
export type ServerSettingsStores = SettingsStores & {
    updateLoop?: { setNextClearVRCXCacheCheck: SetNextClearVRCXCacheCheck };
    friend?: { updateLocalFavoriteFriends: UpdateLocalFavoriteFriends };
    discordPresenceSettings?: { saveDiscordOption: SaveDiscordOption } & Record<string, any>;
};

type Effect = (value: any, stores: ServerSettingsStores) => unknown;

const saveDiscordOption: Effect = (_value, stores) => stores.discordPresenceSettings?.saveDiscordOption();

/** The effects the server runs, by lowercased key. */
const SERVER_EFFECTS: Record<string, Effect> = {
    vrcx_clearvrcxcachefrequency: (value, stores) =>
        // As the settings dialog does.
        stores.updateLoop?.setNextClearVRCXCacheCheck((value / 2) as never),
    vrcx_localfavoritefriendsgroups: (_value, stores) => stores.friend?.updateLocalFavoriteFriends(),
    vrcx_maxtablesize_v2: (value) => database.setMaxTableSize(value),
    vrcx_searchlimit: (value) => database.setSearchTableSize(value),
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

export const SERVER_EFFECT_KEYS: readonly string[] = Object.keys(SERVER_EFFECTS);

/** Each table row with an effect the server does not run, by lowercased key, and why. */
export const EFFECTS_NOT_ON_SERVER: Readonly<Record<string, string>> = {
    vrcx_startatwindowsstartup: 'native: the desktop that changed it registers itself',
    vrcx_startwithsteamvr: 'native: the desktop that changed it registers itself',
    vrcx_enableapplauncher: 'native: the app launcher runs on the desktop',
    vrcx_enableapplauncherautoclose: 'native: the app launcher runs on the desktop',
    vrcx_enableapplauncherrunprocessonce: 'native: the app launcher runs on the desktop',
    vrcx_thememode: 'restyles a page',
    vrcx_applanguage: 'loads a locale for a page; the server is English only',
    vrcx_tabledensity: 'restyles a page',
    vrcx_compacttablemode: 'read only while VRCX_tableDensity is unset; no effect of its own',
    vrcx_trustcolor: 'restyles a page',
    vrcx_notificationicondot: 'the tray icon is a desktop’s',
    vrcx_accessiblestatusindicators: 'restyles a page',
    vrcx_fontfamily: 'restyles a page',
    vrcx_customfontfamily: 'restyles a page',
    vrcx_cjkfontpack: 'restyles a page',
    vrcx_cropinstanceprints: 'prints are cropped where they are saved, on the desktop',
    vrcx_notificationalarmsound: 'the alarm plays on a client',
    vrcx_inventorybundlenotifications: "upstream's notification store watcher runs the check once the field changes",
    vrcx_freestoreitemnotifications: "upstream's notification store watcher runs the check once the field changes",
    vrcx_notificationposition: 'the VR overlay is a desktop’s',
    vrcx_hideprivatefromfeed: 'the wrist feed is a desktop’s',
    vrcx_traydotrules: 'the tray icon is a desktop’s; the ui store is aliased on the server',
    vrcx_photoneventtypefilter: 'the apply function sets the tables’ filters itself'
};

let attached: SettingsApplyContext | null = null;

/**
 * Called once the server's stores exist. Until then (and in the short
 * commands, which have none) a committed setting changes no field.
 */
export function attachSettingsStores(
    stores: ServerSettingsStores,
    configRepository: { getString(key: string, defaultValue: null): Promise<string | null> }
): void {
    attached = {
        stores,
        helpers: UPSTREAM_SETTINGS_HELPERS,
        read: (key) => configRepository.getString(key, null)
    };
}

export function detachSettingsStores(): void {
    attached = null;
}

/** The `apply` of `installConfigVersions`: one client's committed write. */
export async function applyCommittedSetting(write: CommittedConfigWrite): Promise<void> {
    const row = SETTINGS_KEYS_BY_KEY.get(write.key.toLowerCase());
    if (row === undefined || attached === null) {
        return;
    }
    const value = await applySetting(row, write.stored, attached);
    await SERVER_EFFECTS[row.key.toLowerCase()]?.(value, attached.stores as ServerSettingsStores);
}
