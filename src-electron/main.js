require('hazardous');
const path = require('path');
const {
    BrowserWindow,
    ipcMain,
    app,
    clipboard,
    Tray,
    Menu,
    dialog,
    Notification: ElectronNotification,
    nativeImage,
    nativeTheme
} = require('electron');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const { applyApiKeysFrameOverride } = require('./apiKeysFrame');
const { createTempAutoAcceptStore } = require('./tempAutoAcceptStore');
const { verifyWithCustomCa } = require('./customCaTrust');
const { applyZoomLevel, handleZoomCall } = require('./zoom');
const { assertUpdateDownloadAllowed } = require('./updateDownloadGuard');
const { scheduleForceExitFallback } = require('./forceExitFallback');
const { showPersistentNotification } = require('./persistentNotification');
const {
    getOverlayFrameTransport,
    getOverlayShmPath,
    getOverlayFrameResize,
    shouldResizeOverlayWindow,
    isOverlayFrameShapeValid
} = require('./overlayShm');

//app.disableHardwareAcceleration();

// Fork: trust a CA certificate the user imported for a self-signed server
// (customCaCert.js). Runs before anything here touches the network.
const customCaCertPath = require('./customCaCert').install({
    vrcxPath: getVRCXPath(),
    getMainWindow: () => mainWindow
});

function dotnetSetup() {
    const bundledDotNetPath = path.join(process.resourcesPath, 'dotnet-runtime');
    if (fs.existsSync(bundledDotNetPath)) {
        // Include bundled .NET runtime
        process.env.DOTNET_ROOT = bundledDotNetPath;
        process.env.PATH = `${bundledDotNetPath}${path.delimiter}${process.env.PATH}`;
    } else if (process.platform === 'darwin') {
        const dotnetPath = path.join('/usr/local/share/dotnet');
        const dotnetPathArm = path.join('/usr/local/share/dotnet/x64');
        if (fs.existsSync(dotnetPathArm)) {
            process.env.DOTNET_ROOT = dotnetPathArm;
            process.env.PATH = `${dotnetPathArm}${path.delimiter}${process.env.PATH}`;
        } else if (fs.existsSync(dotnetPath)) {
            process.env.DOTNET_ROOT = dotnetPath;
            process.env.PATH = `${dotnetPath}${path.delimiter}${process.env.PATH}`;
        }
    }

    if (!isDotNetInstalled()) {
        app.whenReady().then(() => {
            dialog.showErrorBox(
                'VRCX Headless Desktop',
                'Please install .NET 10.0 Runtime "dotnet-runtime-10.0" to run VRCX Headless Desktop.'
            );
            app.quit();
        });
    }
}
dotnetSetup();

const VRCX_URI_PREFIX = 'vrcx';
let isOverlayActive = false;
let appIsQuitting = false;
const rootDir = app.getAppPath();

/** @type {Electron.Tray} */
let tray = null;

/** @type {Electron.NativeImage | string} */
let trayIcon = null;

/** @type {Map<string, Electron.NativeImage | string>} */
const trayIconCache = new Map();

// Get launch arguments
let appImagePath = process.env.APPIMAGE;
const args = process.argv.slice(1);
const noInstall = args.includes('--no-install');
const x11 = args.includes('--x11');
// `x11` above only ever gated tryRelaunchWithArgs()'s own auto-relaunch
// decision below — it never actually told Chromium to use X11, so the flag
// did nothing on a Wayland session where auto-detection picks the native
// Wayland backend anyway. Found live: on a real Wayland+Vulkan desktop, that
// backend fails ('--ozone-platform=wayland' is not compatible with Vulkan)
// and the window never becomes visible, even though the process, tray icon,
// and agent connection all come up fine — silent enough that only actually
// looking at the screen caught it. Must run before app.whenReady() (and
// before any GPU process spawns), same requirement as any other
// app.commandLine switch.
if (x11) {
    app.commandLine.appendSwitch('ozone-platform', 'x11');
}
const noDesktop = args.includes('--no-desktop');
const startup = args.includes('--startup');
const debug = args.includes('--hot-reload');
const noUpdater = args.includes('--no-updater') || fs.existsSync(path.join(rootDir, '.no-updater'));
// Set on the relaunch spawned by checkAndInstallForkUpdateInner()'s Linux
// branch (below) — lets installVRCX() know this launch is a direct
// continuation of an unattended background update, not a user
// double-clicking the AppImage, so it can skip its own "install to
// ~/Applications?" prompt for this one run. The fork-updater's whole design
// principle is "no confirmation click, ever" (CLAUDE.md §9) — a blocking
// dialog immediately after a silent update violates that regardless of how
// reasonable the question is on a genuine first run.
const postUpdate = args.includes('--post-update');
if (app.isPackaged && process.defaultApp && process.platform !== 'win32') {
    if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient(VRCX_URI_PREFIX, process.execPath, [path.resolve(process.argv[1])]);
    } else {
        app.setAsDefaultProtocolClient(VRCX_URI_PREFIX);
    }
}

const version = getVersion();
const homePath = getHomePath();
tryRelaunchWithArgs(args);
tryCopyFromWinePrefix();
const userDataPath = getElectronUserDataPath();
console.log('Electron userData path:', userDataPath);
try {
    if (!fs.existsSync(userDataPath)) {
        fs.mkdirSync(userDataPath, { recursive: true });
    }
} catch (err) {
    // existsSync() follows symlinks, so a dangling link (e.g. %APPDATA%\VRCX
    // pointing at a drive that's no longer there) reads as "missing" and then
    // mkdirSync() throws — surface that as something actionable, not a crash.
    console.error('Failed to create userData directory:', err);
    dialog.showErrorBox(
        'VRCX Headless Desktop',
        `Could not create the data folder:\n${userDataPath}\n\n${err.message}\n\n` +
            `If ${path.dirname(userDataPath)} is a symbolic link, check that its target still exists.`
    );
    app.exit(1);
    process.exit(1);
}
app.setPath('userData', userDataPath);

/**
 * Generates a RuntimeIdentifier used by dotnet tooling to identify different builds.
 *
 * @returns A RuntimeIdentifier string of the form 'os-arch' eg 'linux-x64'
 */
function getRid() {
    const osMap = { win32: 'win', darwin: 'osx', linux: 'linux', freebsd: 'linux', openbsd: 'linux' };
    const archMap = { x64: 'x64', arm64: 'arm64' };

    const osName = osMap[os.platform()];
    const arch = archMap[os.arch()];

    return `${osName}-${arch}`;
}

try {
    if (app.isPackaged) {
        require(path.join(rootDir, 'build/Electron/VRCX-Headless.cjs'));
    } else {
        // if debugging, we need to get from the platform dir ourselves
        const rid = getRid();
        require(path.join(rootDir, `build/Electron/${rid}/VRCX-Headless.cjs`));
    }
} catch (err) {
    // node-api-dotnet throws a cryptic error when no .NET runtime is installed.
    console.error('Failed to load the .NET backend:', err);
    dialog.showErrorBox(
        'VRCX Headless Desktop',
        'Failed to start the .NET backend. This is most often because the .NET Runtime 10 is not installed.\n\n' +
            'Download it from:\nhttps://dotnet.microsoft.com/en-us/download/dotnet/10.0\n\n' +
            `Details: ${err.message}`
    );
    app.exit(1);
    process.exit(1);
}

const InteropApi = require('./InteropApi');
const interopApi = new InteropApi();

const OVERLAY_WRIST_FRAME_WIDTH = 512;
const OVERLAY_WRIST_FRAME_HEIGHT = 512;
const OVERLAY_HMD_FRAME_WIDTH = 1024;
const OVERLAY_HMD_FRAME_HEIGHT = 1024;
const OVERLAY_SHARED_HEIGHT = OVERLAY_WRIST_FRAME_HEIGHT + OVERLAY_HMD_FRAME_HEIGHT;
const OVERLAY_SHARED_WIDTH = Math.max(OVERLAY_WRIST_FRAME_WIDTH, OVERLAY_HMD_FRAME_WIDTH);
const OVERLAY_FRAME_SIZE = OVERLAY_SHARED_WIDTH * OVERLAY_SHARED_HEIGHT * 4;
// Fork-only: /dev/shm file on Linux, handed to .NET in-process on Windows (see overlayShm.js)
const OVERLAY_FRAME_TRANSPORT = getOverlayFrameTransport(process.platform);
const OVERLAY_SHM_PATH = getOverlayShmPath(process.platform);
const overlayFrameBuffer = Buffer.alloc(OVERLAY_FRAME_SIZE + 1);
let activeNotification = null;

function createOverlayWindowShm() {
    fs.writeFileSync(OVERLAY_SHM_PATH, Buffer.alloc(OVERLAY_FRAME_SIZE + 1));
}

interopApi.getDotNetObject('ProgramElectron').PreInit(version, args);
interopApi.getDotNetObject('VRCXStorage').Load();
interopApi.getDotNetObject('ProgramElectron').Init();
// Phase 5: SQLite and WebApi are no longer initialized here at all. §1's
// ownership table says the .NET side stops opening VRCX.sqlite3 and
// talking to api.vrchat.cloud directly, entirely — both are server-owned
// now, exactly like the web client. VRCXStorage (above) is unaffected: it
// manages VRCX.json, genuinely machine-local config, a separate concern.
interopApi.getDotNetObject('AppApiElectron').Init();
interopApi.getDotNetObject('Discord').Init();
interopApi.getDotNetObject('LogWatcher').Init();

interopApi.getDotNetObject('SystemMonitorElectron').Init();
interopApi.getDotNetObject('AppApiVrElectron').Init();

/**
 * Fork: every `DownloadUpdate`, from the renderer, the agent channel or the
 * pre-window updater, passes `updateDownloadGuard.js` first. Its URL and hash
 * come from the server, so over plain HTTP they prove nothing on their own.
 *
 * @param {unknown} downloadUrl
 * @param {string | null | undefined} connectionUrl The server the values came from
 */
function assertUpdateDownload(downloadUrl, connectionUrl) {
    assertUpdateDownloadAllowed({
        downloadUrl,
        serverUrl: connectionUrl,
        installedVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch
    });
}

/**
 * `interopApi.callMethod` for calls that did not originate in this file
 * (renderer IPC and the agent channel), with the update-download check.
 *
 * @param {unknown} className
 * @param {unknown} methodName
 * @param {unknown[]} args
 */
function callDotNetMethodChecked(className, methodName, args) {
    if (methodName === 'DownloadUpdate') {
        try {
            assertUpdateDownload(args[0], serverConnection.getServerUrl());
        } catch (err) {
            forkUpdater.logFork(err.message);
            throw err;
        }
    }
    return interopApi.callMethod(className, methodName, args);
}

ipcMain.handle('callDotNetMethod', (event, className, methodName, args) => {
    // Fork: AppApiElectron's GetZoom/SetZoom are .NET stubs; zoom lives on the webContents.
    const zoom = handleZoomCall(event.sender, VRCXStorage, className, methodName, args);
    if (zoom.handled) {
        return zoom.value;
    }
    return callDotNetMethodChecked(className, methodName, Array.isArray(args) ? args : []);
});

// Fork: the headless server connection and its IPC handlers (serverConnection.js).
const serverConnection = require('./serverConnection').install({
    getMainWindow: () => mainWindow,
    getVRCXStorage: () => VRCXStorage,
    loadRealApp,
    restartApp,
    callDotNetMethodChecked
});

/** @type {Electron.CrossProcessExports.BrowserWindow} */
let mainWindow = undefined;

const VRCXStorage = interopApi.getDotNetObject('VRCXStorage');
const hasAskedToMoveAppImage = VRCXStorage.Get('VRCX_HasAskedToMoveAppImage') === 'true';

function getCloseToTray() {
    if (process.platform === 'darwin') {
        return true;
    }
    return VRCXStorage.Get('VRCX_CloseToTray') === 'true';
}

const gotTheLock = app.requestSingleInstanceLock();
const strip_vrcx_prefix_regex = new RegExp('^' + VRCX_URI_PREFIX + '://');

if (!gotTheLock) {
    console.log('Another instance is already running. Exiting.');
    app.quit();
} else {
    app.on('second-instance', (_event, commandLine, _workingDirectory) => {
        if (mainWindow && commandLine.length >= 2) {
            try {
                mainWindow.webContents.send(
                    'launch-command',
                    commandLine.pop().trim().replace(strip_vrcx_prefix_regex, '')
                );
            } catch (err) {
                console.error('Error processing second-instance command:', err);
            }
        }
    });

    app.on('open-url', (_event, url) => {
        if (mainWindow && url) {
            mainWindow.webContents.send('launch-command', url.replace(strip_vrcx_prefix_regex, ''));
        }
    });
}

ipcMain.handle('dialog:openFile', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: ['png'] }]
    });

    if (!result.canceled && result.filePaths.length > 0) {
        return result.filePaths[0];
    }
    return null;
});

ipcMain.handle('dialog:openDirectory', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory']
    });

    if (!result.canceled && result.filePaths.length > 0) {
        return result.filePaths[0];
    }
    return null;
});

ipcMain.handle('notification:showNotification', (_event, title, body, icon, persistent) => {
    if (persistent) {
        showPersistentNotification(title, body, icon, () => mainWindow);
        return;
    }
    if (activeNotification) {
        activeNotification.close();
    }

    const notification = new ElectronNotification({
        title,
        body,
        icon
    });
    notification.on('close', () => {
        if (activeNotification === notification) {
            notification.removeAllListeners();
            activeNotification = null;
        }
    });
    activeNotification = notification;
    notification.show();
});

/**
 * Extracted so `vrcx-switch-server` (below) can trigger the exact same
 * clean relaunch the renderer's own "restart VRCX" action already uses —
 * switching servers needs every Pinia store to start fresh against the
 * new one rather than trying to hot-swap already-populated reactive
 * state, and a full relaunch is the simplest way to guarantee that.
 */
function restartApp() {
    if (process.platform === 'linux') {
        // Scheduled first, before anything else in this branch — found live
        // (2026-08-23, second pass): the watchdog spawned *after*
        // destroyTray() never actually appeared in the process tree at all,
        // meaning destroyTray() (this Linux session's tray icon talks to a
        // StatusNotifierItem over DBus, and DBus was already observed
        // flaking elsewhere in this same session) hung synchronously before
        // ever reaching the line that schedules the watchdog. Scheduling it
        // first means it exists no matter what hangs afterward — relaunch,
        // tray teardown, or exit itself.
        scheduleForceExitFallback();
        const options = {
            execPath: process.execPath,
            args: process.argv.slice(1)
        };
        if (appImagePath) {
            options.execPath = appImagePath;
        }
        app.relaunch(options);
        destroyTray();
        app.exit(0);
    } else {
        app.relaunch();
        app.quit();
    }
}

ipcMain.handle('app:restart', (_event, options) => {
    // After the Settings page downloaded an update the new build is already on
    // disk (AppImage) or staged as update.exe (Windows); a plain relaunch left
    // the app closed because app.relaunch() never fires once the force-exit
    // watchdog SIGKILLs a hung teardown, and the Windows installer doesn't
    // relaunch on its own. Use the same detached hand-off as the startup updater.
    if (options?.isUpgrade) {
        if (process.platform === 'linux' && appImagePath) {
            forkUpdater.scheduleAppImageRelaunchAfterUpdate();
            return;
        }
        if (process.platform === 'win32') {
            forkUpdater.scheduleWindowsInstallAfterUpdate();
            return;
        }
    }
    restartApp();
});

ipcMain.handle('app:getOverlayWindow', () => {
    if (overlayWindow && overlayWindow.webContents) {
        return !overlayWindow.webContents.isLoading() && overlayWindow.webContents.isPainting();
    }
    return false;
});

ipcMain.handle('app:updateVr', (_event, active, hmdOverlay, wristOverlay, _menuButton, _overlayHand) => {
    if (!active || (!hmdOverlay && !wristOverlay)) {
        disposeOverlay();
        return;
    }
    if (active && !overlayWindow) {
        try {
            createOverlayWindowOffscreen();
        } catch (err) {
            console.error('Error creating overlay windows:', err);
        }
    }
});

// Fork-only: the temporary auto-accept friend list survives an app restart but
// not a system restart (see tempAutoAcceptStore.js)
const tempAutoAcceptStore = createTempAutoAcceptStore({
    filePath: path.join(userDataPath, 'temp-auto-accept.json'),
    fs,
    os
});
ipcMain.handle('app:getTempAutoAccept', () => tempAutoAcceptStore.load());
ipcMain.handle('app:setTempAutoAccept', (_event, state) => tempAutoAcceptStore.save(state));

ipcMain.handle('app:getArch', () => {
    return process.arch.toString();
});
ipcMain.handle('app:getClipboardText', () => {
    return clipboard.readText();
});

ipcMain.handle('app:getNoUpdater', () => {
    return noUpdater;
});

// Fork (VRCX-Headless): whether this run can install a fork update at all.
// Dotnet/Update.cs can only swap an AppImage in place on Linux, or run the
// NSIS installer from a packaged Windows build. A dev/unpacked run has
// neither, and Settings' Fork Update section says so instead of failing.
ipcMain.handle('app:getCanSelfUpdate', () => {
    if (process.platform === 'win32') {
        return app.isPackaged;
    }
    if (process.platform === 'linux') {
        return Boolean(appImagePath);
    }
    return false;
});

ipcMain.handle('app:setTrayIconNotification', (_event, color) => {
    setTrayIconNotification(color);
});

function tryRelaunchWithArgs(args) {
    if (process.platform !== 'linux' || x11 || args.includes('--ozone-platform-hint=auto')) {
        return;
    }

    const fullArgs = ['--ozone-platform-hint=auto', ...args];

    let execPath = process.execPath;

    if (appImagePath) {
        execPath = appImagePath;
        fullArgs.unshift('--appimage-extract-and-run');
    }

    console.log('Relaunching with args:', fullArgs);

    const child = spawn(execPath, fullArgs, {
        detached: true,
        stdio: 'inherit'
    });

    child.unref();

    scheduleForceExitFallback();
    destroyTray();
    app.exit(0);
}

// Fork: the splash window and the pre-window desktop updater (forkUpdater.js).
const forkUpdater = require('./forkUpdater').install({
    getAppImagePath: () => appImagePath,
    getVRCXPath,
    rootDir,
    x11,
    interopApi,
    serverConnection,
    scheduleForceExitFallback,
    assertUpdateDownload
});

/**
 * Loads the real, unmodified upstream app — same debug/hot-reload branch as
 * before phase 5, just factored out so both the initial boot path and a
 * successful `vrcx-connect-server` call (from the setup screen) can reach
 * it.
 */
let apiKeysFrameOverrideInstalled = false;

/**
 * Lets the in-app "Manage API keys" dialog frame the server's key page; see
 * `apiKeysFrame.js` for exactly what is relaxed and why that is safe.
 */
function installApiKeysFrameOverride() {
    if (apiKeysFrameOverrideInstalled) {
        return;
    }
    apiKeysFrameOverrideInstalled = true;
    mainWindow.webContents.session.webRequest.onHeadersReceived(
        { urls: ['http://*/admin/api-keys*', 'https://*/admin/api-keys*'] },
        (details, callback) => callback(applyApiKeysFrameOverride(details, serverConnection.getServerUrl()))
    );
}

function loadRealApp() {
    installApiKeysFrameOverride();
    // The imported CA is otherwise trusted by Node only; Chromium needs it for
    // the API-keys iframe (see customCaTrust.js).
    mainWindow.webContents.session.setCertificateVerifyProc((request, callback) =>
        callback(
            verifyWithCustomCa(request, serverConnection.getServerUrl(), () =>
                fs.existsSync(customCaCertPath) ? fs.readFileSync(customCaCertPath, 'utf8') : null
            )
        )
    );
    const indexPath = path.join(rootDir, 'build/html/index.html');
    mainWindow.loadFile(indexPath);
    if (debug) {
        mainWindow.loadURL('http://localhost:9000/index.html');
        mainWindow.webContents.openDevTools();
    }
}

/**
 * `client-desktop/setup.html` needs no Vite build of its own — it's a
 * plain password-and-server-URL form with no dependency on `src/**`, same
 * reasoning as `client-web/bootstrap.js`'s login form being hand-rolled DOM
 * rather than a Vue component.
 */
function loadServerSetup() {
    mainWindow.loadFile(path.join(rootDir, 'client-desktop/setup.html'));
}

ipcMain.handle('app:flashWindow', () => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isFocused()) {
        mainWindow.flashFrame(true);
    }
});

function sendSystemTheme() {
    if (mainWindow && !mainWindow.isDestroyed() && nativeTheme.themeSource === 'system') {
        mainWindow.webContents.send('systemThemeChanged', nativeTheme.shouldUseDarkColors);
    }
}

ipcMain.handle('app:setThemeSource', (_event, source) => {
    if (!['system', 'light', 'dark'].includes(source)) {
        return;
    }
    nativeTheme.themeSource = source;
    sendSystemTheme();
});

nativeTheme.on('updated', sendSystemTheme);

function createWindow() {
    console.log('Creating main window');

    if (mainWindow) {
        console.log('Main window already exists.');
    }

    app.commandLine.appendSwitch('enable-speech-dispatcher');

    const x = parseInt(VRCXStorage.Get('VRCX_LocationX')) || 0;
    const y = parseInt(VRCXStorage.Get('VRCX_LocationY')) || 0;
    const width = parseInt(VRCXStorage.Get('VRCX_SizeWidth')) || 1920;
    const height = parseInt(VRCXStorage.Get('VRCX_SizeHeight')) || 1080;
    const zoomLevel = parseFloat(VRCXStorage.Get('VRCX_ZoomLevel')) || 0;
    mainWindow = new BrowserWindow({
        x,
        y,
        width,
        height,
        icon: path.join(rootDir, 'images/VRCX.png'),
        autoHideMenuBar: true,
        titleBarStyle: 'hiddenInset',
        title: 'VRCX Headless Desktop',
        webPreferences: {
            backgroundThrottling: false,
            preload: path.join(__dirname, 'preload.js')
        }
    });
    // The real app's own build/html/index.html (upstream, untouched) still
    // titles itself plain "VRCX" — Electron otherwise follows the loaded
    // page's <title> on every navigation, which would silently revert the
    // distinguishing name above the moment the real app finishes loading.
    // Pinning it here, rather than editing that upstream file, keeps this
    // purely a fork-side concern.
    mainWindow.on('page-title-updated', (titleEvent) => titleEvent.preventDefault());
    // Windows log-off/shutdown (Fast Startup keeps os.uptime() running across it)
    mainWindow.on('session-end', () => tempAutoAcceptStore.clear());
    applyWindowState();

    // Phase 5: gate on an already-connected, still-valid server session
    // before loading the real app at all — mirrors client-web/bootstrap.js's
    // own refreshSession() check. A stored token now survives a `serve`
    // restart on its own (server/src/http-auth.js's signed, stateless
    // tokens), and refreshServerSession() also slides its expiry forward on
    // every launch — so this only falls through to the setup screen once
    // the token is genuinely gone (never paired, explicitly logged out, or
    // finally aged out past SESSION_TTL_MS with no launch in between).
    // completeSession() (called inside refreshServerSession() on success)
    // already opens the agent socket, so there's nothing left to do here
    // beyond loading the real app.
    //
    // Reads the *default* entry from the multi-server list, not a flat
    // single-server key — loadServers() also handles migrating an older
    // install's VRCX_ServerUrl/VRCX_ServerToken into that list the first
    // time it runs.
    serverConnection.connectDefaultServer().then((connected) => {
        if (connected) {
            loadRealApp();
        } else {
            // The default server specifically failed — if there's at
            // least one *other* stored server, client-desktop/setup.js's
            // own multi-server picker (fed by vrcx-list-servers) surfaces
            // it immediately instead of only offering a bare URL field for
            // a server already known not to be working right now.
            loadServerSetup();
        }
    });

    // add proxy config, doesn't work, thanks electron
    // const proxy = VRCXStorage.Get('VRCX_Proxy');
    // if (proxy) {
    //     session.setProxy(
    //         { proxyRules: proxy.replaceAll('://', '=') },
    //         function () {
    //             mainWindow.loadFile(indexPath);
    //         }
    //     );
    //     session.setProxy({
    //         proxyRules: proxy.replaceAll('://', '=')
    //     });
    // }

    // Open the DevTools.
    // mainWindow.webContents.openDevTools()

    mainWindow.webContents.on('did-finish-load', () => {
        mainWindow.webContents.setZoomLevel(zoomLevel);
    });

    mainWindow.webContents.on('before-input-event', (_event, input) => {
        if (input.control && input.key === '=') {
            applyZoomLevel(mainWindow.webContents, VRCXStorage, mainWindow.webContents.getZoomLevel() + 1);
        }
        if (input.control && input.key === '-') {
            applyZoomLevel(mainWindow.webContents, VRCXStorage, mainWindow.webContents.getZoomLevel() - 1);
        }
    });

    mainWindow.webContents.on('zoom-changed', (_event, zoomDirection) => {
        const currentZoom = mainWindow.webContents.getZoomLevel();
        applyZoomLevel(mainWindow.webContents, VRCXStorage, zoomDirection === 'in' ? currentZoom + 1 : currentZoom - 1);
    });
    mainWindow.webContents.setVisualZoomLevelLimits(1, 5);

    mainWindow.on('close', (closeEvent) => {
        //console.log("mainWindow.on('close')");

        if (getCloseToTray() && !appIsQuitting) {
            closeEvent.preventDefault();
            mainWindow.hide();
        } else {
            app.quit();
        }
    });

    mainWindow.on('resize', () => {
        const [width, height] = mainWindow.getSize().map((size) => size.toString());
        mainWindow.webContents.send('setWindowSize', { width, height });
    });

    mainWindow.on('move', () => {
        const [x, y] = mainWindow.getPosition().map((coord) => coord.toString());
        mainWindow.webContents.send('setWindowPosition', { x, y });
    });

    mainWindow.on('maximize', () => {
        mainWindow.webContents.send('setWindowState', '2');
    });

    mainWindow.on('minimize', () => {
        mainWindow.webContents.send('setWindowState', '1');
    });

    mainWindow.on('unmaximize', () => {
        mainWindow.webContents.send('setWindowState', '0');
    });

    mainWindow.on('restore', () => {
        mainWindow.webContents.send('setWindowState', '0');
    });

    mainWindow.on('focus', () => {
        mainWindow.flashFrame(false);
        mainWindow.webContents.send('onBrowserFocus');
    });

    mainWindow.on('blur', () => {
        mainWindow.webContents.send('onBrowserBlur');
    });
}

let overlayWindow = undefined;

function createOverlayWindowOffscreen() {
    if (!OVERLAY_FRAME_TRANSPORT) {
        console.error('Offscreen overlay is only supported on Linux and Windows.');
        return;
    }
    isOverlayActive = true;
    if (OVERLAY_SHM_PATH && !fs.existsSync(OVERLAY_SHM_PATH)) {
        createOverlayWindowShm();
    }

    const x = parseInt(VRCXStorage.Get('VRCX_LocationX')) || 0;
    const y = parseInt(VRCXStorage.Get('VRCX_LocationY')) || 0;
    const width = OVERLAY_SHARED_WIDTH;
    const height = OVERLAY_SHARED_HEIGHT;

    overlayWindow = new BrowserWindow({
        x,
        y,
        width,
        height,
        icon: path.join(rootDir, 'images/VRCX.png'),
        autoHideMenuBar: true,
        transparent: true,
        frame: false,
        show: false,
        webPreferences: {
            partition: 'vrcx-vr-overlay',
            offscreen: true,
            backgroundThrottling: false,
            preload: path.join(__dirname, 'preload.js')
        }
    });
    overlayWindow.webContents.setFrameRate(48);

    let fileUrl = require('url').pathToFileURL(path.join(rootDir, 'build/html/vr.html')).href;
    if (debug) {
        fileUrl = 'http://localhost:9000/vr.html';
    }
    overlayWindow.loadURL(fileUrl, { userAgent: version });
    // Use paint event for offscreen rendering
    let overlayResizeAttemptMs = null;
    let overlayDroppedFrames = 0;
    overlayWindow.webContents.on('paint', (_event, _dirty, image) => {
        // Fork-only: Windows clamps the hidden window to its display's work area (see overlayShm.js). Undo that
        // after the first paint, and drop the mis-shaped frames painted until then instead of stretching them.
        if (
            shouldResizeOverlayWindow(
                overlayWindow.getContentSize(),
                OVERLAY_SHARED_WIDTH,
                OVERLAY_SHARED_HEIGHT,
                Date.now(),
                overlayResizeAttemptMs
            )
        ) {
            overlayResizeAttemptMs = Date.now();
            overlayWindow.setContentSize(OVERLAY_SHARED_WIDTH, OVERLAY_SHARED_HEIGHT);
        }
        if (!isOverlayFrameShapeValid(image.getSize(), OVERLAY_SHARED_WIDTH, OVERLAY_SHARED_HEIGHT)) {
            // Log the first drop and then every 300th, so a window the OS refuses to resize is visible
            if (overlayDroppedFrames++ % 300 === 0) {
                const { width, height } = image.getSize();
                console.warn(`Overlay frame ${width}x${height} dropped: wrong shape (${overlayDroppedFrames} so far)`);
            }
            return;
        }
        // Fork-only: with display scaling the bitmap is larger than the frame .NET expects (see overlayShm.js)
        const resize = getOverlayFrameResize(image.getSize(), OVERLAY_SHARED_WIDTH, OVERLAY_SHARED_HEIGHT);
        const buffer = (resize ? image.resize(resize) : image).toBitmap();
        //console.log('Captured frame via paint event, size:', buffer.length);
        if (OVERLAY_FRAME_TRANSPORT === 'dotnet') {
            submitOverlayFrameToDotNet(buffer);
        } else {
            writeOverlayFrame(buffer);
        }
    });
}

// Fork-only: Windows frame transport (see overlayShm.js). One Buffer is registered with .NET once and reused:
// passing a fresh Buffer per frame leaks it (OverlayFrameSinkElectron.cs explains why).
let overlayDotNetBuffer = null;

function submitOverlayFrameToDotNet(imageBuffer) {
    try {
        const sink = interopApi.getDotNetObject('OverlayFrameSinkElectron');
        if (!overlayDotNetBuffer) {
            overlayDotNetBuffer = Buffer.alloc(OVERLAY_FRAME_SIZE);
            sink.SetSharedBuffer(overlayDotNetBuffer);
        }
        if (imageBuffer.length < OVERLAY_FRAME_SIZE) {
            return;
        }
        imageBuffer.copy(overlayDotNetBuffer, 0, 0, OVERLAY_FRAME_SIZE);
        sink.Commit();
    } catch (err) {
        console.error('Error submitting overlay frame:', err);
    }
}

function writeOverlayFrame(imageBuffer) {
    let fd;
    try {
        fd = fs.openSync(OVERLAY_SHM_PATH, 'r+');
        overlayFrameBuffer[0] = 0; // not ready
        imageBuffer.copy(overlayFrameBuffer, 1, 0, OVERLAY_FRAME_SIZE);
        overlayFrameBuffer[0] = 1; // ready
        fs.writeSync(fd, overlayFrameBuffer);
        //console.log('Wrote frame to shared memory');
    } catch (err) {
        console.error('Error writing frame to shared memory:', err);
    } finally {
        if (typeof fd === 'number') {
            fs.closeSync(fd);
        }
    }
}

function destroyTray() {
    if (tray) {
        tray.destroy();
        tray = null;
    }
}

/**
 * Tray icon for a dot color (`null` = no dot). Colors come from the renderer's
 * tray dot rules (`src/shared/constants/trayDot.js`); `red` is the original
 * `VRCX_notify.*`, the rest are `VRCX_notify_<color>.*`
 * (`scripts/generate-tray-icons.sh`).
 *
 * @param {string | null} color
 */
function getTrayIconForColor(color) {
    const base = !color ? 'VRCX' : color === 'red' ? 'VRCX_notify' : `VRCX_notify_${color}`;
    if (!/^[A-Za-z_]+$/.test(base)) {
        return trayIcon;
    }
    const cached = trayIconCache.get(base);
    if (cached) {
        return cached;
    }
    let icon;
    if (process.platform === 'win32') {
        icon = path.join(rootDir, `images/${base}.ico`);
    } else {
        const size = process.platform === 'darwin' ? 16 : 64;
        const image = nativeImage.createFromPath(path.join(rootDir, `images/${base}.png`));
        if (image.isEmpty()) {
            // Unknown color / missing asset: better the plain red dot than no icon.
            return base === 'VRCX' ? trayIcon : getTrayIconForColor('red');
        }
        icon = image.resize({ width: size, height: size });
    }
    trayIconCache.set(base, icon);
    return icon;
}

function createTray() {
    trayIcon = getTrayIconForColor(null);
    tray = new Tray(trayIcon);
    const contextMenu = Menu.buildFromTemplate([
        {
            label: 'Open',
            type: 'normal',
            click: function () {
                mainWindow.show();
            }
        },
        {
            label: 'DevTools',
            type: 'normal',
            click: function () {
                mainWindow.webContents.openDevTools();
            }
        },
        {
            label: 'Quit VRCX Headless Desktop',
            type: 'normal',
            click: function () {
                appIsQuitting = true;
                app.quit();
            }
        }
    ]);
    tray.setToolTip('VRCX Headless Desktop');
    tray.setContextMenu(contextMenu);

    tray.on('click', () => {
        mainWindow.show();
    });
}

/**
 * @param {string | boolean | null} color Dot color name, `null`/`false` for no
 *   dot. `true` is the pre-color-rules protocol and means red.
 */
function setTrayIconNotification(color) {
    if (tray) {
        const resolved = color === true ? 'red' : typeof color === 'string' ? color : null;
        tray.setImage(getTrayIconForColor(resolved));
    }
}

async function installVRCX() {
    console.log('Home path:', homePath);
    console.log('AppImage path:', appImagePath);
    if (!appImagePath) {
        console.error('AppImage path is not available!');
        return;
    }
    if (noInstall) {
        interopApi.getDotNetObject('Update').Init(appImagePath);
        console.log('Skipping installation.');
        return;
    }

    // Rename to this fork's own AppImage filename — deliberately not plain
    // "VRCX.AppImage" (upstream's own convention here, otherwise
    // unmodified): that's the exact filename the real desktop app installs
    // to, so a machine with both installed would have each one silently
    // overwrite the other's copy in ~/Applications on every launch.
    const currentName = path.basename(appImagePath);
    const expectedName = 'VRCX-Headless.AppImage';
    if (currentName !== expectedName) {
        const newPath = path.join(path.dirname(appImagePath), expectedName);
        try {
            // remove existing VRCX-Headless.AppImage
            if (fs.existsSync(newPath)) {
                fs.unlinkSync(newPath);
            }
            fs.renameSync(appImagePath, newPath);
            console.log('AppImage renamed to:', newPath);
            appImagePath = newPath;
        } catch (err) {
            console.error(`Error renaming AppImage ${newPath}`, err);
            dialog.showErrorBox('VRCX Headless Desktop', `Failed to rename AppImage ${newPath}`);
            return;
        }
    }

    // ask to move AppImage to ~/Applications — skipped for a post-update
    // relaunch (see `postUpdate`'s own definition near the top of this
    // file): the fork-updater's whole point is zero interaction, and this
    // question is only meaningful on a genuine first run anyway, not a
    // relaunch of an AppImage that was already sitting wherever it was.
    // Not persisted to VRCXStorage — a later ordinary (non-post-update)
    // launch still asks, same as before this existed.
    const appImageHomePath = `${homePath}/Applications/${expectedName}`;
    if (!hasAskedToMoveAppImage && !postUpdate && appImagePath !== appImageHomePath) {
        const result = dialog.showMessageBoxSync(mainWindow, {
            type: 'question',
            title: 'VRCX Headless Desktop',
            message: 'Do you want to install VRCX Headless Desktop?',
            detail: 'VRCX Headless Desktop will be moved to your ~/Applications folder.',
            buttons: ['No', 'Yes']
        });
        if (result === 0) {
            console.log('Cancel AppImage move to ~/Applications');
            // don't ask again
            VRCXStorage.Set('VRCX_HasAskedToMoveAppImage', 'true');
            VRCXStorage.Save();
        }
        if (result === 1) {
            console.log('Moving AppImage to ~/Applications');
            try {
                const applicationsPath = path.join(homePath, 'Applications');
                // create ~/Applications if it doesn't exist
                if (!fs.existsSync(applicationsPath)) {
                    fs.mkdirSync(applicationsPath);
                }
                // remove existing VRCX-Headless.AppImage
                if (fs.existsSync(appImageHomePath)) {
                    fs.unlinkSync(appImageHomePath);
                }
                fs.renameSync(appImagePath, appImageHomePath);
                appImagePath = appImageHomePath;
                console.log('AppImage moved to:', appImageHomePath);
                await updateDesktopFile();
            } catch (err) {
                console.error(`Error moving AppImage ${appImageHomePath}`, err);
                dialog.showErrorBox('VRCX Headless Desktop', `Failed to move AppImage ${appImageHomePath}`);
                return;
            }
        }
    }

    // inform .NET side about AppImage path
    interopApi.getDotNetObject('Update').Init(appImagePath);
}

/**
 * Create or update this fork's desktop file.
 *
 * If the --no-desktop flag is set this function does nothing.
 * If there is an existing .desktop file, it will be updated with the current AppImage path.
 * If there is no .desktop file, the one inside the current AppImage will be copied to applications dir and
 * updated to the path of the AppImage.
 *
 * Found live (2026-08-23): this used to read and write `VRCX.desktop` —
 * the exact filename the real upstream desktop app installs to. Two
 * bugs from that one filename: (1) it never actually matched anything
 * real, since electron-builder's own `desktopName` (package.json) names
 * the file bundled *inside* this fork's own AppImage `VRCX-Headless.desktop`,
 * so the "no existing file" branch's `desktop-file-install` source path
 * was always wrong and silently failed on every genuinely fresh install;
 * (2) on a machine with the real desktop app also installed, whichever
 * one launched most recently would silently overwrite the other's
 * `~/.local/share/applications/VRCX.desktop` entry — the Name/Exec a user
 * clicks in their app launcher would flip depending on launch order, the
 * exact "which VRCX is this" confusion this fork's whole naming pass
 * exists to avoid. Both are fixed by using this fork's own distinct
 * filename throughout — it can never collide with the real app's entry,
 * and now actually matches what's bundled.
 *
 * @returns Void
 */
function updateDesktopFile() {
    if (noDesktop) {
        console.log('Skipping desktop file creation.');
        return;
    }

    const desktopFileName = 'VRCX-Headless.desktop';
    const applicationsDir = path.join(homePath, '.local/share/applications');
    const existingDesktopFilePath = path.join(applicationsDir, desktopFileName);

    // Found live (2026-08-28): a plain double-click launch (going through
    // this Exec= line, with no argv of its own to add flags to) crashed
    // outright — a real SIGTRAP/coredump, not a graceful failure — on a
    // Wayland+Vulkan session, matching the exact native-ozone-platform
    // incompatibility `tryRelaunchWithArgs()` above already exists to work
    // around. That function can't reliably win this race: Chromium's own
    // ozone-platform selection happens natively, early enough that it can
    // beat our JS relaunch decision depending on system timing — reproduced
    // live as intermittent (some launches crashed, some didn't, all from
    // the exact same binary and Exec= line). The only actually reliable fix
    // is for the very first exec to already carry the flag, so there's
    // nothing left to race. `tryRelaunchWithArgs()` stays as a fallback for
    // launches that don't go through this Exec= line at all (a terminal,
    // a file manager, `--startup`, etc).
    const ozoneSuffix = x11 ? '' : ' --ozone-platform-hint=auto';
    // Found live the same day, on a machine with a custom CA cert imported
    // (`customCaCertPath`'s own doc comment above): even with that
    // self-relaunch's `env: process.env` fix, the *packaged* AppImage build
    // still hit the exact same "no window, nothing logged" failure the fix
    // was meant to solve — reproducible every time on that machine, despite
    // the identical code path working fine in an unpackaged dev run. The
    // packaged-vs-dev discrepancy itself wasn't root-caused (FUSE mounting,
    // `AppRun`'s own script logic, and sandbox/namespace probing were all
    // individually verified fine), so rather than leave every custom-CA-cert
    // user depending on a relaunch path proven flaky in exactly this
    // configuration, this Exec= line bakes the env var in directly via the
    // `env` command — a standard, well-supported Exec= pattern — so that
    // relaunch never needs to fire for a desktop-icon launch at all. Purely
    // additive: `customCaCertPath`'s own self-relaunch stays as the fallback
    // for a launch that doesn't go through this Exec= line (a terminal, a
    // file manager, `--startup`), and this line self-heals on the very next
    // launch after any `vrcx-import-ca-cert`/`vrcx-remove-ca-cert` call,
    // since `updateDesktopFile()` runs unconditionally on every startup.
    const caCertPrefix = fs.existsSync(customCaCertPath) ? `env NODE_EXTRA_CA_CERTS=${customCaCertPath} ` : '';
    const execValue = `${caCertPrefix}${appImagePath}${ozoneSuffix}`;

    // note that when using spawnSync you DO NOT quote any paths as they are passed directly to the process
    try {
        // Create/update the desktop file when needed
        if (fs.existsSync(existingDesktopFilePath)) {
            var editResult = spawnSync('desktop-file-edit', [
                '--set-key=Exec',
                `--set-value=${execValue}`,
                existingDesktopFilePath
            ]);

            if (editResult.error) {
                console.log(`Error trying to update ${desktopFileName} file: `, editResult.error.message);
            } else {
                console.log(`Updated desktop file: ${existingDesktopFilePath} to exec ${execValue}`);
            }
        } else {
            const exeDir = path.dirname(app.getPath('exe'));
            const packageAppImagePath = path.join(exeDir, desktopFileName);

            var installResult = spawnSync('desktop-file-install', [
                '--set-key=Exec',
                `--set-value=${execValue}`,
                `--dir=${applicationsDir}`,
                '--rebuild-mime-info-cache',
                packageAppImagePath
            ]);

            if (installResult.error) {
                console.log(`Error trying to install ${desktopFileName} file: `, installResult.error.message);
            } else {
                console.log(`Installed desktop file to: ${applicationsDir} using exec ${execValue}`);
            }
        }
    } catch (err) {
        console.error('Error creating desktop file:', err);
        dialog.showErrorBox('VRCX Headless Desktop', 'Failed to create desktop entry.');
        return;
    }
}

function getElectronUserDataPath() {
    const electronUserData = 'ElectronUserData';
    if (process.platform === 'win32') {
        return path.join(getVRCXPath(), electronUserData);
    }
    if (process.platform === 'darwin') {
        return path.join(process.env.HOME, 'Library/Caches/VRCX', electronUserData);
    }
    // Linux or other
    let cacheHome = process.env.XDG_CACHE_HOME;
    if (!cacheHome) {
        cacheHome = path.join(process.env.HOME, '.cache');
    }
    return path.join(cacheHome, 'VRCX', electronUserData);
}

function getVRCXPath() {
    if (process.platform === 'win32') {
        return path.join(process.env.APPDATA, 'VRCX');
    } else if (process.platform === 'darwin') {
        return path.join(process.env.HOME, 'Library/Application Support/VRCX');
    }
    // Linux or other
    let configHome = process.env.XDG_CONFIG_HOME;
    if (!configHome) {
        configHome = path.join(process.env.HOME, '.config');
    }
    return path.join(configHome, 'VRCX');
}

function getHomePath() {
    const relativeHomePath = path.join(app.getPath('home'));
    try {
        const absoluteHomePath = fs.realpathSync(relativeHomePath);
        return absoluteHomePath;
    } catch (err) {
        console.error('Error resolving absolute home path:', err);
        return relativeHomePath;
    }
}

function getVersion() {
    try {
        const versionFile = fs.readFileSync(path.join(rootDir, 'Version'), 'utf8').trim();

        // look for trailing git hash "-22bcd96" to indicate a nightly
        // upstream build; the displayed number itself is this fork's own
        // release version (package.json's `version`, patched at build time
        // by build-scripts/patch-package-version.js to the same
        // <vrcx-date-no-dots>.<fork-build>.0 scheme as the Docker/desktop
        // release tag — see CLAUDE.md's "Server/Docker versioning") rather
        // than upstream's own date-only `Version` file, so this actually
        // identifies which fork release is installed
        const version = versionFile.split('-');
        const forkVersion = app.getVersion();
        console.log('Version:', versionFile, 'Fork version:', forkVersion);
        if (version.length > 0 && version[version.length - 1].length == 7) {
            return `VRCX Headless Nightly ${forkVersion}`;
        } else {
            return `VRCX Headless ${forkVersion}`;
        }
    } catch (err) {
        console.error('Error reading Version:', err);
        return 'VRCX Headless Nightly Build';
    }
}

function isDotNetInstalled() {
    let dotnetPath;

    if (process.env.DOTNET_ROOT) {
        const dotnetExe = process.platform === 'win32' ? 'dotnet.exe' : 'dotnet';
        dotnetPath = path.join(process.env.DOTNET_ROOT, dotnetExe);
        if (!fs.existsSync(dotnetPath)) {
            // fallback to command
            dotnetPath = 'dotnet';
        }
    } else {
        // fallback to command
        dotnetPath = 'dotnet';
    }

    console.log('Checking for .NET installation at:', dotnetPath);

    // Fallback to system .NET runtime
    const result = spawnSync(dotnetPath, ['--list-runtimes'], {
        encoding: 'utf-8'
    });
    if (result.error) {
        console.error('Error checking .NET runtimes:', result.error);
        return false;
    }
    return result.stdout?.includes('.NETCore.App 10.0');
}

function tryCopyFromWinePrefix() {
    try {
        if (!fs.existsSync(getVRCXPath())) {
            // try copy from old wine path
            const userName = process.env.USER || process.env.USERNAME;
            const oldPath = path.join(homePath, '.local/share/vrcx/drive_c/users', userName, 'AppData/Roaming/VRCX');
            const newPath = getVRCXPath();
            if (fs.existsSync(oldPath)) {
                fs.mkdirSync(newPath, { recursive: true });
                const files = fs.readdirSync(oldPath);
                for (const file of files) {
                    const oldFilePath = path.join(oldPath, file);
                    const newFilePath = path.join(newPath, file);
                    if (fs.lstatSync(oldFilePath).isDirectory()) {
                        continue;
                    }
                    fs.copyFileSync(oldFilePath, newFilePath);
                }
            }
        }
    } catch (err) {
        console.error('Error copying from wine prefix:', err);
        dialog.showErrorBox('VRCX Headless Desktop', 'Failed to copy database from wine prefix.');
    }
}

function applyWindowState() {
    if (VRCXStorage.Get('VRCX_StartAsMinimizedState') === 'true' && startup) {
        if (getCloseToTray()) {
            mainWindow.hide();
            return;
        }
        mainWindow.minimize();
        return;
    }
    const windowState = parseInt(VRCXStorage.Get('VRCX_WindowState')) || -1;
    switch (windowState) {
        case -1:
            break;
        case 0:
            mainWindow.restore();
            break;
        case 1:
            mainWindow.minimize();
            break;
        case 2:
            mainWindow.maximize();
            break;
    }
}

app.whenReady().then(async () => {
    forkUpdater.showSplash();
    const updateApplied = await forkUpdater.checkAndInstallForkUpdate();
    forkUpdater.closeSplash();
    if (updateApplied) {
        // This process has already called app.exit() and is on its way out
        // — see checkAndInstallForkUpdate's own doc comment for why the
        // rest of startup (createWindow()/createTray()/installVRCX(), all
        // of which spin up real GPU/tray/native state) must not run here.
        return;
    }
    createWindow();
    createTray();
    installVRCX();

    // only initialise when the app is ready otherwise it could get called early and crash the app
    app.on('activate', function () {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        } else {
            // Ensure main window shows when clicking Dock icon (critical for macOS)
            if (mainWindow && !mainWindow.isVisible()) {
                mainWindow.show();
            }
        }
    });
});

function disposeOverlay() {
    if (!isOverlayActive) {
        return;
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
        const { webContents } = overlayWindow;
        if (webContents && !webContents.isDestroyed()) {
            webContents.removeAllListeners('paint');
            webContents.stopPainting();
        }
        overlayWindow.close();
    }
    overlayWindow = undefined;
    isOverlayActive = false;
    if (OVERLAY_SHM_PATH && fs.existsSync(OVERLAY_SHM_PATH)) {
        fs.unlinkSync(OVERLAY_SHM_PATH);
    }
}

app.on('before-quit', function () {
    //console.log('before-quit');

    // Mark it as a quitting state to make macOS Dock's "Quit" action take effect.
    appIsQuitting = true;
    scheduleForceExitFallback();
    disposeOverlay();
    destroyTray();

    app.exit(0);
});

app.on('window-all-closed', function () {
    //console.log('window-all-closed');
    disposeOverlay();

    if (process.platform !== 'darwin') {
        app.quit();
    }
});
