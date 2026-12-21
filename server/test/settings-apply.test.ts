/**
 * A client's committed settings write applied to the server's stores
 * (`server/src/commit/settings-apply.ts`, `shared/settings/apply.ts`): one
 * case per kind of row, each effect once, and nothing for a key outside the
 * table or for the server's own writes.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_KEYS_BY_KEY } from '../../shared/protocol/settings-keys.ts';
import { applySetting, type SettingsApplyContext } from '../../shared/settings/apply.ts';
import { UPSTREAM_SETTINGS_HELPERS } from '../../client-web/shims/settings-helpers.ts';
import { database } from '../../vrcx-patched/src/services/database/index.js';
import { attachSettingsStores, detachSettingsStores } from '../src/commit/settings-apply.ts';
import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';
import { dispatchRpc } from '../src/rpc.ts';

function fakeStores() {
    return {
        generalSettings: { localFavoriteFriendsGroups: [], autoAcceptInviteRequests: 'Off' } as Record<string, any>,
        appearanceSettings: {
            hideNicknames: false,
            navWidth: 240,
            sidebarSortMethods: [],
            sidebarSortMethod1: '',
            sidebarSortMethod2: '',
            sidebarSortMethod3: '',
            tableDensity: 'standard',
            themeMode: 'system',
            isDarkMode: false
        } as Record<string, any>,
        advancedSettings: { notificationOpacity: 100, youTubeApiKey: '' } as Record<string, any>,
        notificationsSettings: { notificationTimeout: 3000 } as Record<string, any>,
        discordPresenceSettings: { discordActive: false, saveDiscordOption: vi.fn() } as Record<string, any>,
        wristOverlaySettings: {} as Record<string, any>,
        trayDotSettings: {} as Record<string, any>,
        tempAutoAcceptSettings: { hours: 12 } as Record<string, any>,
        vrcx: { clearVRCXCacheFrequency: 172800, maxTableSize: 500, searchLimit: 50000 } as Record<string, any>,
        vrcxUpdater: { autoUpdateVRCX: 'Off', noUpdater: true } as Record<string, any>,
        photon: {
            state: { photonLobbyTimeoutThreshold: 6000, photonOverlayMessageTimeout: 6000 },
            chatboxUserBlacklist: new Map()
        } as Record<string, any>,
        avatarProvider: { avatarRemoteDatabaseProviderList: [], avatarRemoteDatabaseProvider: '' } as Record<
            string,
            any
        >,
        updateLoop: { setNextClearVRCXCacheCheck: vi.fn() },
        friend: { updateLocalFavoriteFriends: vi.fn() }
    };
}

describe('applySetting', () => {
    let stores: ReturnType<typeof fakeStores>;
    let stored: Record<string, string | null>;
    let context: SettingsApplyContext;
    const apply = (key: string, value: string | null) => {
        stored[key] = value;
        return applySetting(SETTINGS_KEYS_BY_KEY.get(key.toLowerCase()), value, context);
    };

    beforeEach(() => {
        stores = fakeStores();
        stored = {};
        context = {
            stores,
            helpers: UPSTREAM_SETTINGS_HELPERS,
            read: async (key) => stored[key] ?? null
        };
    });

    it('assigns one field with the getter it is read with', async () => {
        await apply('VRCX_hideNicknames', 'true');
        expect(stores.appearanceSettings.hideNicknames).toBe(true);
        await apply('VRCX_autoAcceptInviteRequests', 'All Favorites');
        expect(stores.generalSettings.autoAcceptInviteRequests).toBe('All Favorites');
        // A fraction written with setInt to a key read with getFloat.
        await apply('VRCX_notificationOpacity', '0.5');
        expect(stores.advancedSettings.notificationOpacity).toBe(0.5);
        await apply('VRCX_clearVRCXCacheFrequency', '7200');
        expect(stores.vrcx.clearVRCXCacheFrequency).toBe(7200);
    });

    it("parses a JSON value, and gives a removed key the initialiser's default", async () => {
        await apply('VRCX_localFavoriteFriendsGroups', '["local:1"]');
        expect(stores.generalSettings.localFavoriteFriendsGroups).toEqual(['local:1']);
        await apply('VRCX_hideNicknames', 'true');
        await apply('VRCX_hideNicknames', null);
        expect(stores.appearanceSettings.hideNicknames).toBe(false);
    });

    it.each([
        ['VRCX_autoAcceptInviteGroups', 'autoAcceptInviteGroups'],
        ['VRCX_autoStateChangeGroups', 'autoStateChangeGroups']
    ])('gives a removed JSON list %s an empty list, not the text of one', async (key, field) => {
        await apply(key, '["grp_1"]');
        expect(stores.generalSettings[field]).toEqual(['grp_1']);
        await apply(key, null);
        expect(stores.generalSettings[field]).toEqual([]);
    });

    it('gives a removed JSON setting with a named default its built value', async () => {
        await apply('VRCX_tablePageSizes', '[10]');
        await apply('VRCX_tablePageSizes', null);
        expect(stores.appearanceSettings.tablePageSizes).toEqual([10, 15, 20, 25, 50, 100]);
        await apply('VRCX_sidebarSortMethods', null);
        expect(stores.appearanceSettings.sidebarSortMethods).toEqual([
            'Sort Private to Bottom',
            'Sort by Time in Instance',
            'Sort by Last Active'
        ]);
    });

    it("runs the initialiser's rule", async () => {
        await apply('VRCX_navPanelWidth', '9000');
        expect(stores.appearanceSettings.navWidth).toBe(480);
        await apply('VRCX_notificationTimeout', '4500');
        expect(stores.notificationsSettings.notificationTimeout).toBe(4500);
        await apply('VRCX_searchLimit', '5');
        expect(stores.vrcx.searchLimit).toBe(UPSTREAM_SETTINGS_HELPERS.searchLimitMin);
        // The table limits dialog's range, held for a value written by any client.
        await apply('VRCX_maxTableSize_v2', '999999999');
        expect(stores.vrcx.maxTableSize).toBe(UPSTREAM_SETTINGS_HELPERS.tableMaxSizeMax);
        // The temporary auto-accept list's hours: 1 to 72, 12 when unset.
        await apply('VRCXHeadless_tempAutoAcceptHours', '500');
        expect(stores.tempAutoAcceptSettings.hours).toBe(72);
        await apply('VRCXHeadless_tempAutoAcceptHours', '0');
        expect(stores.tempAutoAcceptSettings.hours).toBe(1);
        await apply('VRCXHeadless_tempAutoAcceptHours', null);
        expect(stores.tempAutoAcceptSettings.hours).toBe(12);
        await apply('VRCXHeadless_tempAutoAcceptHours', '6');
        await apply('VRCXHeadless_tempAutoAcceptHours', 'soon');
        expect(stores.tempAutoAcceptSettings.hours).toBe(12);
    });

    it('sets every field of a field set: VRCX_sidebarSortMethods sets four refs', async () => {
        const methods = ['Sort by Status', 'Sort Alphabetically', 'Sort by Last Seen'];
        await apply('VRCX_sidebarSortMethods', JSON.stringify(methods));
        expect(stores.appearanceSettings.sidebarSortMethods).toEqual(methods);
        expect(stores.appearanceSettings.sidebarSortMethod1).toBe(methods[0]);
        expect(stores.appearanceSettings.sidebarSortMethod2).toBe(methods[1]);
        expect(stores.appearanceSettings.sidebarSortMethod3).toBe(methods[2]);
    });

    it('runs a named apply function', async () => {
        // The computed refs would write the key again: the state is set.
        await apply('VRCX_photonOverlayMessageTimeout', '9000');
        expect(stores.photon.state.photonOverlayMessageTimeout).toBe(9000);
        await apply('VRCX_chatboxUserBlacklist', '{"usr_a":"A"}');
        expect(stores.photon.chatboxUserBlacklist).toEqual(new Map([['usr_a', 'A']]));
        await apply(
            'VRCX_avatarRemoteDatabaseProviderList',
            '["https://api.avtrdb.com/v1/avatar/search/vrcx","https://example.invalid/search"]'
        );
        expect(stores.avatarProvider.avatarRemoteDatabaseProviderList).toEqual([
            'https://api.avtrdb.com/v3/avatar/search/vrcx',
            'https://example.invalid/search'
        ]);
        expect(stores.avatarProvider.avatarRemoteDatabaseProvider).toBe('https://api.avtrdb.com/v3/avatar/search/vrcx');
        await apply('VRCX_ThemeMode', 'light');
        expect(stores.appearanceSettings).toMatchObject({ themeMode: 'light', isDarkMode: false });
        await apply('VRCX_autoUpdateVRCX', 'Auto Install');
        expect(stores.vrcxUpdater.autoUpdateVRCX).toBe('Off');
    });

    it('reads VRCX_compactTableMode only while VRCX_tableDensity is unset', async () => {
        await apply('VRCX_compactTableMode', 'true');
        expect(stores.appearanceSettings.tableDensity).toBe('compact');
        await apply('VRCX_tableDensity', 'comfortable');
        expect(stores.appearanceSettings.tableDensity).toBe('comfortable');
        await apply('VRCX_compactTableMode', 'false');
        expect(stores.appearanceSettings.tableDensity).toBe('comfortable');
    });
});

describe('applyCommittedSetting', () => {
    let dir: string;
    let handle: DatabaseHandle;
    let stores: ReturnType<typeof fakeStores>;
    const clientWrite = (method: string, args: unknown[], base?: number) =>
        runAsRpcClient('client-aaaa1111', () =>
            dispatchRpc(handle, { target: 'config', method, args, ...(base === undefined ? {} : { base }) })
        );
    /** A whole-value write names the version it was based on. */
    const wholeValueWrite = async (key: string, value: string) =>
        clientWrite('setString', [key, value], await handle.configVersions.getVersion(key));

    beforeAll(async () => {
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-settings-apply-'));
        handle = await openDatabase({
            databasePath: path.join(dir, 'VRCX.sqlite3'),
            create: true,
            connection: 'worker'
        });
        await migrate(handle);
    });

    beforeEach(() => {
        stores = fakeStores();
        attachSettingsStores(stores as never, handle.configRepository);
    });

    afterEach(() => {
        detachSettingsStores();
        vi.restoreAllMocks();
    });

    afterAll(async () => {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it("applies a client's write before replying", async () => {
        expect((await clientWrite('setBool', ['VRCX_hideNicknames', true])).ok).toBe(true);
        expect(stores.appearanceSettings.hideNicknames).toBe(true);
    });

    it('runs each effect once', async () => {
        await clientWrite('setString', ['VRCX_clearVRCXCacheFrequency', '7200']);
        expect(stores.updateLoop.setNextClearVRCXCacheCheck).toHaveBeenCalledExactlyOnceWith(3600);
        await wholeValueWrite('VRCX_localFavoriteFriendsGroups', '["local:2"]');
        expect(stores.friend.updateLocalFavoriteFriends).toHaveBeenCalledOnce();
        await clientWrite('setBool', ['discordActive', true]);
        expect(stores.discordPresenceSettings.saveDiscordOption).toHaveBeenCalledOnce();
        const setMaxTableSize = vi.spyOn(database, 'setMaxTableSize');
        await clientWrite('setInt', ['VRCX_maxTableSize_v2', 750]);
        expect(setMaxTableSize).toHaveBeenCalledExactlyOnceWith(750);
        expect(stores.vrcx.maxTableSize).toBe(750);
        // Held to the range `db.setMaxTableSize` is held to over RPC.
        setMaxTableSize.mockClear();
        await clientWrite('setInt', ['VRCX_maxTableSize_v2', 5_000_000]);
        expect(setMaxTableSize).toHaveBeenCalledExactlyOnceWith(UPSTREAM_SETTINGS_HELPERS.tableMaxSizeMax);
        expect(stores.vrcx.maxTableSize).toBe(UPSTREAM_SETTINGS_HELPERS.tableMaxSizeMax);
    });

    it('applies nothing for a write of the stored value', async () => {
        await wholeValueWrite('VRCX_localFavoriteFriendsGroups', '["local:3"]');
        stores.friend.updateLocalFavoriteFriends.mockClear();
        await wholeValueWrite('VRCX_localFavoriteFriendsGroups', '["local:3"]');
        expect(stores.friend.updateLocalFavoriteFriends).not.toHaveBeenCalled();
    });

    it("changes no field for a key not in the table, or for the server's own write", async () => {
        const before = structuredClone({ ...stores, updateLoop: null, friend: null, discordPresenceSettings: null });
        await clientWrite('setString', ['VRCX_notASetting', 'x']);
        await handle.configRepository.setBool('VRCX_hideNicknames', true);
        expect({ ...stores, updateLoop: null, friend: null, discordPresenceSettings: null }).toEqual(before);
    });
});
