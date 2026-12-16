/**
 * Client-side replacement for `src/stores/updateLoop.js` (phase 5), aliased
 * in for the Electron/Linux build. Same reasoning as
 * `client-web/shims/update-loop.ts` for the VRChat-API-polling half — the
 * server's `serve` command runs the one real 1Hz daemon loop for that, so a
 * second copy ticking in every connected desktop client would just be
 * redundant duplicate polling. Ships with the full real store surface from
 * the start (not just `updateLoop()`, the one method `src/app.js` calls) —
 * `src/stores/auth.js` and `src/coordinators/authCoordinator.js` call
 * `setNextCurrentUserRefresh` directly, found the hard way building
 * `client-web`'s version first (invariant 4: a stub has to match the
 * *whole* public surface).
 *
 * Found live (2026-08-17): the real `updateLoop.js` also has an
 * `if (LINUX && ...)` block polling `AppApi.IsGameRunning()`/
 * `IsSteamVRRunning()`, `LogWatcher.GetLogLines()`, and `vrStore.vrInit()`
 * once a second — upstream's mechanism for the Linux Electron client to
 * check *local-machine* state itself, as opposed to the VRChat-API state
 * above. Aliasing the whole store to a no-op silently dropped that block
 * everywhere: it can't run server-side either, since the server's own
 * `LINUX` compile flag is `false` (`server/src/globals.ts` — the server is
 * neither the CEF/Windows nor the Electron/Linux build). Net effect: the
 * "game" status indicator, SteamVR detection, VR init, and GameLog tailing
 * were all silently dead on the desktop client. Unlike the VRChat-API half,
 * these four are genuinely local-machine capabilities this client already
 * has direct native access to (`window.AppApi`/`window.LogWatcher` are the
 * real `InteropApi.*` objects here, per the seam table) — so this file runs
 * them itself instead of relying on any server relay, on any OS (not
 * `LINUX`-gated — the real flag only ever meant "not CefSharp", which
 * already pushes this same state its own way via `ExecuteScriptAsync`, and
 * this shim is never even loaded under `WINDOWS`/CefSharp in the first
 * place).
 *
 * The desktop also drives the two outputs upstream's loop drives and the
 * server no longer reaches, because the server answers native calls without
 * forwarding them: Discord presence every three seconds, which goes to the
 * Discord app on this PC, and the automatic VRChat settings backup every
 * hour, on a device that can take a real one (`client-desktop/device/backup-gate.ts`).
 *
 * The device reader (`client-desktop/device/reader.ts`) is drained on every
 * tick, signed in or not, so game state and log lines reach the device
 * outbox from start-up; upstream gets the lines only while signed in, as it
 * did when this loop read the native queue only then.
 */
import { defineStore } from 'pinia';

import { runUpdateIsGameRunningFlow } from '../../vrcx/src/coordinators/gameCoordinator.js';
import { addGameLogEvent } from '../../vrcx/src/coordinators/gameLogCoordinator.js';
import { useDiscordPresenceSettingsStore } from '../../vrcx/src/stores/settings/discordPresence.js';
import { useVrStore } from '../../vrcx/src/stores/vr.js';
import { useVrcxStore } from '../../vrcx/src/stores/vrcx.js';
import { createGameRunningRecorder, maybeAutoBackup } from '../device/backup-gate.ts';
import { currentDeviceChannel } from '../device/reader.ts';
import { installCurrentInstanceSync } from '../../client-web/shims/current-instance-sync.ts';
import { watchState } from '../../vrcx/src/services/watchState.js';

function setIpcTimeout() {}
function setNextCurrentUserRefresh() {}
function setNextDiscordUpdate() {}
function setNextGroupInstanceRefresh() {}
function setNextClearVRCXCacheCheck() {}

export const useUpdateLoopStore = defineStore('UpdateLoop', () => {
    const vrStore = useVrStore();
    const vrcxStore = useVrcxStore();
    const discordPresenceSettingsStore = useDiscordPresenceSettingsStore();
    let started = false;
    // Ticks until each runs, as upstream's loop counts them.
    let nextDiscordUpdate = 0;
    let nextAutoBackup = 3600;
    // Whether the last Discord update ran with presence on: turned off on another device, only the setting changes
    // here, so one more update runs to take the presence down.
    let discordWasActive = false;
    const playRecord = createGameRunningRecorder();
    const agent: any = window.vrcxDesktopAgent;
    const hostedStateHost = agent?.headlessStateHost === true;

    async function localMachineLoop() {
        try {
            const channel = await currentDeviceChannel();
            // The reader samples the game state itself, and stores a change even while signed out.
            const game = channel
                ? await channel.reader.tick()
                : { gameRunning: await AppApi.IsGameRunning(), steamVRRunning: await AppApi.IsSteamVRRunning() };
            await playRecord.note(game.gameRunning);
            if (watchState.isLoggedIn) {
                const logLines = await LogWatcher.GetLogLines();
                if (logLines) {
                    await Promise.all(logLines.map((logLine) => addGameLogEvent(logLine)));
                }
                await runUpdateIsGameRunningFlow(game.gameRunning, game.steamVRRunning);
                if (!hostedStateHost) {
                    // Side effects (VR overlay feed, Discord presence, automatic backup) are owned by the
                    // agent's headless state host when one is attached; the page's store graph only follows
                    // game state for the UI.
                    vrStore.vrInit(); // TODO: make this event based
                    if (--nextDiscordUpdate <= 0) {
                        nextDiscordUpdate = 3;
                        const discordActive = Boolean(discordPresenceSettingsStore.discordActive);
                        if (discordActive || discordWasActive) {
                            discordPresenceSettingsStore.updateDiscord();
                        }
                        discordWasActive = discordActive;
                    }
                    if (--nextAutoBackup <= 0) {
                        nextAutoBackup = 3600;
                        // Not awaited, as upstream does not: reading the registry can be slow.
                        maybeAutoBackup(vrcxStore, Date.now(), channel?.reader.holdsSeat() ?? false).catch((err) =>
                            console.error(err)
                        );
                    }
                }
            }
        } catch (err) {
            console.error(err);
        }
        // It catches its own errors, so the promise never rejects.
        setTimeout(() => void localMachineLoop(), 1000);
    }

    function updateLoop() {
        if (started) {
            return;
        }
        started = true;
        // Fork addition: applies the Current Instance snapshot the server publishes.
        installCurrentInstanceSync();
        void localMachineLoop();
    }

    return {
        nextGroupInstanceRefresh: 0,
        nextCurrentUserRefresh: 0,
        nextDiscordUpdate: 0,
        ipcTimeout: 0,
        updateLoop,
        setIpcTimeout,
        setNextCurrentUserRefresh,
        setNextDiscordUpdate,
        setNextGroupInstanceRefresh,
        setNextClearVRCXCacheCheck
    };
});
