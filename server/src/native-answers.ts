/**
 * What the server's stand-ins for the desktop's native objects (`AppApi`,
 * `LogWatcher`, `Discord`, `AssetBundleManager`, `globals.ts`) answer when no
 * desktop is attached: one fixed answer per method, each with its reason.
 *
 * The answers matter where upstream branches on them. Most methods are
 * actions or setters whose effect belongs on a desktop, and answer
 * `undefined`, as the stand-ins always have. The rest answer what a machine
 * without VRChat, a registry or a game log would.
 *
 * `server/test/native-answers.test.ts` scans every module the server can
 * load for calls on the four globals and fails on a method this table does
 * not list, so a method upstream starts calling is a decision at the next
 * sync rather than a silent `undefined`.
 */

export type NativeClass = 'AppApi' | 'LogWatcher' | 'Discord' | 'AssetBundleManager';

const nothing = () => undefined;

export const NATIVE_ANSWERS: Record<NativeClass, Record<string, () => unknown>> = {
    AppApi: {
        // Writes metadata into a screenshot file on the desktop.
        AddScreenshotMetadata: nothing,
        // The desktop's own updater; the server is updated by redeploying it.
        CancelUpdate: nothing,
        // No update installer is staged on the server.
        CheckForUpdateExe: () => false,
        // Starts the desktop's game-process check, which reports back by event.
        CheckGameRunning: nothing,
        // No update download is running on the server.
        CheckUpdateProgress: () => 0,
        // There is no clipboard on the server.
        CopyImageToClipboard: nothing,
        // Crops print files in the desktop's pictures folder.
        CropAllPrints: nothing,
        // No print file to crop; upstream logs the failure.
        CropPrintImage: () => false,
        // Unset: dates are formatted in the runtime's own locale.
        CurrentCulture: nothing,
        // Deletes metadata from screenshot files on the desktop.
        DeleteAllScreenshotMetadata: nothing,
        // An OS notification belongs on the desktop.
        DesktopNotification: nothing,
        // The desktop's own updater.
        DownloadUpdate: nothing,
        // The VR overlay runs on the desktop.
        ExecuteVrOverlayFunction: nothing,
        // Image uploads are not supported on the server, so the upload fails as it always has.
        FileLength: nothing,
        // There is no window to focus.
        FocusWindow: nothing,
        // No sound file to read; upstream falls back to no custom sound.
        GetAudioBase64: () => null,
        // There is no clipboard on the server.
        GetClipboard: () => '',
        // No colour data; upstream warns and keeps the default colours.
        GetColourBulk: nothing,
        // Name colours are drawn by the clients.
        GetColourFromUserID: nothing,
        // No image cache on the server; only the VR overlay uses the path.
        GetImage: () => '',
        // No launch link waits on the server, so start-up skips it.
        GetLaunchCommand: () => '',
        // No game install; the same empty answer as upstream's own fallback.
        GetVRChatLaunchArguments: () => '',
        // No registry on the server.
        GetVRChatRegistry: nothing,
        // No registry; the backup's parse fails and it stores nothing.
        GetVRChatRegistryJson: nothing,
        // No registry on the server.
        GetVRChatRegistryKey: nothing,
        // No registry on the server.
        GetVRChatRegistryKeyString: nothing,
        // No local avatar moderation file on the server.
        GetVRChatUserModeration: nothing,
        // The server's own version, which the update check reads at store set-up.
        GetVersion: () => globalThis.VERSION,
        // No registry on the server, so no backup or restore starts from it.
        HasVRChatRegistryFolder: () => false,
        // Announces start-up to a running game over local IPC.
        IPCAnnounceStart: nothing,
        // The server runs no game; game state comes from the desktop.
        IsGameRunning: () => false,
        // The server runs no SteamVR.
        IsSteamVRRunning: () => false,
        // Image uploads are not supported on the server.
        MD5File: nothing,
        // An OVR Toolkit notification belongs on the desktop.
        OVRTNotification: nothing,
        // There is no file dialog on the server.
        OpenFileSelectorDialog: nothing,
        // There is no folder dialog on the server.
        OpenFolderSelectorDialog: nothing,
        // There is no browser to open a link in.
        OpenLink: nothing,
        // There is no browser to open a link in.
        OpenSteamStorePage: nothing,
        // There is no folder to open on the server.
        OpenUGCPhotosFolder: nothing,
        // Image hosts for the desktop's VR overlay.
        PopulateImageHosts: nothing,
        // The server runs no game to quit.
        QuitGame: nothing,
        // No VRChat config file on the server.
        ReadConfigFile: nothing,
        // Image uploads are not supported on the server.
        ResizeImageToFitLimits: nothing,
        // The server is restarted by its host, not by a client's updater.
        RestartApplication: nothing,
        // Saves a file in the desktop's pictures folder.
        SaveEmojiToFile: nothing,
        // Saves a file in the desktop's pictures folder.
        SavePrintToFile: nothing,
        // Saves a file in the desktop's pictures folder.
        SaveStickerToFile: nothing,
        // Local IPC to a running game.
        SendIpc: nothing,
        // Apps launched with VRChat run on the desktop.
        SetAppLauncherSettings: nothing,
        // Start with the OS is the desktop's setting.
        SetStartup: nothing,
        // Start with SteamVR is the desktop's setting.
        SetStartupSteamVR: nothing,
        // The VR overlay's state belongs on the desktop.
        SetVR: nothing,
        // No registry on the server.
        SetVRChatRegistry: nothing,
        // No registry on the server.
        SetVRChatRegistryKey: nothing,
        // There are no developer tools on the server.
        ShowDevTools: nothing,
        // Image uploads are not supported on the server.
        SignFile: nothing,
        // The game is launched on the desktop.
        StartGame: nothing,
        // The game is launched on the desktop.
        StartGameFromPath: nothing,
        // The game is launched on the desktop.
        TryOpenInstanceInVrc: nothing,
        // True, so the crash check finds no crash and never writes a crash event or relaunches.
        VrcClosedGracefully: () => true,
        // No VRChat config file on the server.
        WriteConfigFile: nothing,
        // An XSOverlay notification belongs on the desktop.
        XSNotification: nothing
    },
    LogWatcher: {
        // No game log on the server; an empty list ends upstream's read loop.
        Get: () => [],
        // No game log on the server.
        GetLogLines: () => [],
        // No game log on the server, so the notification backfill finds nothing.
        GetNotificationLog: () => [],
        // Resets the desktop's log reader.
        Reset: nothing,
        // Sets where the desktop's log reader stops.
        SetDateTill: nothing
    },
    Discord: {
        // Presence goes to the Discord app on the desktop.
        SetActive: nothing,
        // Presence goes to the Discord app on the desktop.
        SetAssets: nothing
    },
    AssetBundleManager: {
        // No VRChat cache on the server.
        CheckVRChatCache: nothing,
        // No VRChat cache on the server.
        DeleteCache: nothing,
        // No VRChat cache on the server, so none of it is used.
        GetCacheSize: () => 0,
        // No VRChat cache on the server.
        GetVRChatCacheFullLocation: nothing,
        // No VRChat cache on the server.
        SweepCache: nothing
    }
};
