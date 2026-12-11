/**
 * A setting another device changed, applied live to a client's stores
 * (`client-web/shims/settings-live.ts`): assigned without echoing a config
 * write back, a page restyle left to the reload prompt, a key outside the
 * table left alone, and no native effect run for a change made elsewhere.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SETTINGS_KEYS } from '../../shared/protocol/settings-keys.ts';
import { SharedClientConfigRepository } from '../../client-web/shims/config-repository.ts';
import {
    CLIENT_EFFECT_KEYS,
    createSettingsLive,
    EFFECTS_NOT_ON_CLIENT,
    storedFormOfValue
} from '../../client-web/shims/settings-live.ts';

const rpc = vi.fn();
let config: SharedClientConfigRepository;
let stores: Record<string, any>;
let stored: Record<string, string>;

function liveFor() {
    return createSettingsLive({ stores: () => stores, read: async (key) => stored[key] ?? null });
}

beforeEach(() => {
    rpc.mockReset();
    rpc.mockResolvedValue({ version: 1 });
    config = new SharedClientConfigRepository(rpc);
    stored = {};
    const appearanceSettings: Record<string, any> = { themeMode: 'system' };
    let hideNicknames = false;
    // As a store whose field writes its key when set, which applying must not echo.
    Object.defineProperty(appearanceSettings, 'hideNicknames', {
        get: () => hideNicknames,
        set: (value: boolean) => {
            hideNicknames = value;
            void config.setBool('VRCX_hideNicknames', value);
        },
        enumerable: true
    });
    stores = {
        appearanceSettings,
        generalSettings: { isStartAtWindowsStartup: false, autoAcceptInviteGroups: [] },
        friend: { updateLocalFavoriteFriends: vi.fn() }
    };
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('settings applied live', () => {
    it('assigns a table key with no config write sent back', async () => {
        expect(await liveFor().apply('VRCX_hideNicknames', false, true)).toBe('applied');
        expect(stores.appearanceSettings.hideNicknames).toBe(true);
        expect(rpc).not.toHaveBeenCalled();
        // Outside the apply, the same setter writes as it always does.
        stores.appearanceSettings.hideNicknames = false;
        await vi.waitFor(() => expect(rpc).toHaveBeenCalledOnce());
    });

    it("runs the row's client effect", async () => {
        await liveFor().apply('VRCX_localFavoriteFriendsGroups', false, '["local:1"]');
        expect(stores.generalSettings.localFavoriteFriendsGroups).toEqual(['local:1']);
        expect(stores.friend.updateLocalFavoriteFriends).toHaveBeenCalledOnce();
    });

    it('reads the value when the message left it out', async () => {
        stored.VRCX_autoAcceptInviteGroups = '["grp_a"]';
        await liveFor().apply('VRCX_autoAcceptInviteGroups', false, undefined);
        expect(stores.generalSettings.autoAcceptInviteGroups).toEqual(['grp_a']);
    });

    it('leaves a key outside the table alone, and asks for a reload for a theme', async () => {
        const before = JSON.stringify(stores);
        expect(await liveFor().apply('isGameNoVR', false, true)).toBe('none');
        expect(await liveFor().apply('VRCX_ThemeMode', false, 'dark')).toBe('reload');
        expect(JSON.stringify(stores)).toBe(before);
    });

    it('never runs an effect that acts on the machine for a change made on another device', async () => {
        const AppApi = { SetStartup: vi.fn(), SetStartupSteamVR: vi.fn() };
        vi.stubGlobal('AppApi', AppApi);
        Object.assign(stores, {
            discordPresenceSettings: { discordActive: false, saveDiscordOption: vi.fn() },
            notificationsSettings: { notificationPosition: 'topCenter' },
            appearanceSettings: Object.assign(stores.appearanceSettings, { notificationIconDot: true }),
            wristOverlaySettings: { hidePrivateFromFeed: false },
            ui: { updateTrayIconNotify: vi.fn() },
            vr: { updateVRConfigVars: vi.fn() },
            sharedFeed: { loadSharedFeed: vi.fn() }
        });
        const live = liveFor();
        await live.apply('VRCX_StartAtWindowsStartup', false, true);
        await live.apply('discordActive', false, true);
        await live.apply('VRCX_notificationPosition', false, 'bottomLeft');
        await live.apply('VRCX_notificationIconDot', false, false);
        await live.apply('VRCX_hidePrivateFromFeed', false, true);
        // The fields change; the start-up registration follows at this desktop's next start.
        expect(stores.generalSettings.isStartAtWindowsStartup).toBe(true);
        expect(stores.discordPresenceSettings.discordActive).toBe(true);
        expect(stores.notificationsSettings.notificationPosition).toBe('bottomLeft');
        expect(AppApi.SetStartup).not.toHaveBeenCalled();
        expect(stores.discordPresenceSettings.saveDiscordOption).not.toHaveBeenCalled();
        expect(stores.vr.updateVRConfigVars).not.toHaveBeenCalled();
        expect(stores.ui.updateTrayIconNotify).not.toHaveBeenCalled();
        expect(stores.sharedFeed.loadSharedFeed).not.toHaveBeenCalled();
    });

    it("sends the person's own change to another setting made while a remote change is being applied", async () => {
        let release: (value: string | null) => void = () => {};
        const held = new Promise<string | null>((resolve) => (release = resolve));
        // Applying VRCX_compactTableMode reads the stored density: the apply waits there.
        const applying = createSettingsLive({ stores: () => stores, read: () => held }).apply(
            'VRCX_compactTableMode',
            false,
            true
        );
        await new Promise((resolve) => setTimeout(resolve, 0));
        await config.setString('VRCX_desktopToast', 'Always');
        expect(rpc).toHaveBeenCalledWith('setString', ['VRCX_desktopToast', 'Always'], undefined);
        release(null);
        await applying;
    });

    it('turns a message value back into the string it was stored as', () => {
        expect(storedFormOfValue(true)).toBe('true');
        expect(storedFormOfValue(3)).toBe('3');
        expect(storedFormOfValue('x')).toBe('x');
        expect(storedFormOfValue(['a'])).toBe('["a"]');
        expect(storedFormOfValue(null)).toBeNull();
    });

    it("decides each effect's fate on a client", () => {
        const decided = (key: string) => CLIENT_EFFECT_KEYS.includes(key) || key in EFFECTS_NOT_ON_CLIENT;
        const undecided = SETTINGS_KEYS.filter(
            (row) => row.effect !== null && !row.clientReload && !decided(row.key.toLowerCase())
        ).map((row) => row.key);
        expect(undecided).toEqual([]);
    });
});
