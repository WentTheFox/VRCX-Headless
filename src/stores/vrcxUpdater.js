import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import { toast } from 'vue-sonner';
import { useI18n } from 'vue-i18n';

import { logWebRequest } from '../services/appConfig';
import { branches, links } from '../shared/constants';
import { getWhatsNewRelease, normalizeReleaseVersion } from '../shared/constants/whatsNewReleases';
import { changeLogRemoveLinks } from '../shared/utils';
import { isHostLinux } from '../shared/utils/hostOs.js';

import configRepository from '../services/config';

const emptyWhatsNewDialog = () => ({
    visible: false,
    titleKey: '',
    subtitleKey: '',
    items: []
});

// Fork (VRCX-Headless): see shouldAnnounceCurrentVersion.
const forkAnnouncesChangelog = true;

export const useVRCXUpdaterStore = defineStore('VRCXUpdater', () => {
    const { t } = useI18n();

    const arch = ref('x64');
    const noUpdater = ref(false);
    const isMacOS = computed(() => navigator.platform.includes('Mac'));

    const appVersion = ref('');
    // Fork addition (VRCX-Headless): `VERSION` is Vite's compile-time global
    // (src/vite.config.js's `define` block) — upstream's own date-only
    // `Version` file, installed the same way as a real global by
    // server/src/globals.js for the headless server. It's always this raw
    // upstream string regardless of platform/branding, unlike `appVersion`
    // above (this fork's own release version) — surfaced separately in
    // Settings as "Based on VRCX version" so the two don't get conflated.
    const upstreamVersion = ref('');
    const autoUpdateVRCX = ref('Auto Download');
    const latestAppVersion = ref('');
    const branch = ref('Stable');
    const vrcxId = ref('');
    const checkingForVRCXUpdate = ref(false);
    const VRCXUpdateDialog = ref({
        visible: false,
        updatePending: false,
        updatePendingIsLatest: false,
        release: '',
        releases: []
    });
    const changeLogDialog = ref({
        visible: false,
        buildName: '',
        changeLog: ''
    });
    const whatsNewDialog = ref(emptyWhatsNewDialog());
    const pendingVRCXUpdate = ref(false);
    const pendingVRCXInstall = ref('');
    const updateInProgress = ref(false);
    const updateProgress = ref(0);
    const updateToastRelease = ref('');

    async function initVRCXUpdaterSettings() {
        if (LINUX) {
            arch.value = await window.electron.getArch();
            noUpdater.value = await window.electron.getNoUpdater();
            console.log('Architecture:', arch.value);
            // Fork (VRCX-Headless): see canSelfUpdate.
            canSelfUpdate.value = (await window.electron.getCanSelfUpdate?.()) ?? true;
            if (!canSelfUpdate.value) {
                forkUpdateStatus.value = 'unsupported';
            }
        }
        if (isMacOS.value) {
            noUpdater.value = true;
        }
        // Fork addition (VRCX-Headless): the headless server has no install
        // flow this could ever act on, and unlike a real client build,
        // nothing here ever sets `noUpdater` from a native `getNoUpdater()`
        // call — left unguarded, this store's own self-invoked init (below)
        // hits VRCX's update API on every server boot for nothing, logging a
        // spurious "Failed to check for VRCX update" if that API is
        // unreachable from wherever `serve` happens to be deployed.
        // `HEADLESS` only ever exists as a real global on the server
        // (server/src/globals.js) — undefined, hence falsy, everywhere else.
        if (typeof HEADLESS !== 'undefined' && HEADLESS) {
            noUpdater.value = true;
        }

        const [VRCX_autoUpdateVRCX, VRCX_id] = await Promise.all([
            configRepository.getString('VRCX_autoUpdateVRCX', 'Auto Download'),
            configRepository.getString('VRCX_id', '')
        ]);

        if (VRCX_autoUpdateVRCX === 'Auto Install') {
            autoUpdateVRCX.value = 'Auto Download';
        } else {
            autoUpdateVRCX.value = VRCX_autoUpdateVRCX;
        }
        if (noUpdater.value) {
            autoUpdateVRCX.value = 'Off';
        }

        appVersion.value = await AppApi.GetVersion();
        upstreamVersion.value = VERSION;
        vrcxId.value = VRCX_id;

        await initBranch();
        await loadVrcxId();

        let checkedForUpdatesDuringAnnouncement = false;
        if (await shouldAnnounceCurrentVersion()) {
            const shown = await showWhatsNewDialog();
            if (shown) {
                await markCurrentVersionAsSeen();
            } else if (isRecognizedStableReleaseVersion()) {
                const result = await showChangeLogDialog({ prefetch: true });
                checkedForUpdatesDuringAnnouncement = result.checkedForUpdates;
                if (result.shown) {
                    await markCurrentVersionAsSeen();
                }
            }
        } else {
            await syncCurrentVersionState();
        }
        if (autoUpdateVRCX.value !== 'Off' && !checkedForUpdatesDuringAnnouncement) {
            await checkForVRCXUpdate();
        }
    }

    const currentVersion = computed(() => appVersion.value.replace(' Headless', ''));

    // Fork addition (VRCX-Headless): the server-driven desktop updater.
    // Deliberately separate state/functions from everything above —
    // `checkForVRCXUpdate`/`getAssetOfInterest`/`downloadVRCXUpdate`/etc.
    // stay exactly as upstream wrote them, pointed at upstream's own
    // `api0.vrcx.app` channel and permanently dormant behind `.no-updater`
    // (CLAUDE.md §9). This is a wholly new, additive flow: the server and
    // desktop client are released together under the same
    // `<vrcx-date>.<fork-build>.0` version, so the right update target for
    // a given install isn't "whatever's newest on GitHub" but "whatever the
    // connected server is running" — see CLAUDE.md's desktop-updater
    // write-up for the full design.
    const forkUpdateStatus = ref('idle'); // 'idle' | 'checking' | 'in-sync' | 'installing' | 'mismatch-offline' | 'unsupported'
    // False for a dev/unpacked run with no installer to update (main.js's
    // app:getCanSelfUpdate). Settings shows why and disables Check Now.
    const canSelfUpdate = ref(true);
    const forkServerVersion = ref('');
    const forkUpdateError = ref('');
    // The GitHub repo (as a URL, for the Settings input) fork updates are
    // fetched from. Stored in the shared (server-side) config so the server
    // and every device agree, and so main.js's pre-window check — which asks
    // the server, with no renderer to consult — uses it too. Locked when the
    // server sets VRCX_UPDATE_REPO.
    const FORK_REPO_CONFIG_KEY = 'VRCX_forkUpdateRepo';
    const defaultForkRepoUrl = links.github;
    const forkUpdateRepoUrl = ref(defaultForkRepoUrl);
    const forkUpdateRepoLocked = ref(false);

    /**
     * @param {string} input GitHub URL or `owner/name`
     * @returns {string | null} Canonical `owner/name`, or null if invalid
     */
    function parseForkRepo(input) {
        const match = String(input ?? '')
            .trim()
            .match(
                /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/
            );
        if (!match || /^\.+$/.test(match[1]) || /^\.+$/.test(match[2])) {
            return null;
        }
        return `${match[1]}/${match[2]}`;
    }

    async function loadForkUpdateRepo() {
        try {
            const saved = await configRepository.getString(FORK_REPO_CONFIG_KEY, '');
            if (saved && parseForkRepo(saved)) {
                forkUpdateRepoUrl.value = `https://github.com/${saved}`;
            }
        } catch {
            // Keep the default.
        }
    }
    loadForkUpdateRepo();

    /**
     * Validates and saves the repo typed in Settings to the shared config.
     * Saving the default clears the preference.
     *
     * @returns {Promise<boolean>} False if the input isn't a GitHub repo
     */
    async function setForkUpdateRepo(input) {
        const slug = parseForkRepo(input);
        if (!slug || forkUpdateRepoLocked.value) {
            if (!slug) {
                toast.error(t('message.vrcx_updater.fork_repo_invalid'));
            }
            return false;
        }
        const isDefault = slug.toLowerCase() === parseForkRepo(defaultForkRepoUrl).toLowerCase();
        forkUpdateRepoUrl.value = `https://github.com/${slug}`;
        await configRepository.setString(FORK_REPO_CONFIG_KEY, isDefault ? '' : slug);
        return true;
    }

    // Bare `<vrcx-date>.<minor>.<patch>`, stripped of the `VRCX `/`VRCX
    // Nightly ` prefix `currentVersion` still carries — this is what's
    // actually compared against the target release version below.
    const installedForkVersion = computed(() => currentVersion.value.replace(/^VRCX (Nightly )?/, ''));

    /**
     * `Dotnet/Update.cs`'s `DownloadUpdate` treats a missing/empty hash as
     * "skip the check" and downloads anyway — reasonable for upstream's own
     * permanently-dormant flow, not acceptable for something that installs
     * with no confirmation click. Rather than silently falling back to "no
     * hash" whenever `digest` isn't in the expected shape, this throws —
     * GitHub could in principle change its digest algorithm (or stop
     * populating it) at some point, and a silent fallback would then look
     * *exactly* like "nothing to update," forever, with no signal anything
     * had changed. A thrown error surfaces through `installForkUpdate`'s own
     * try/catch instead, as a specific, readable failure.
     *
     * @param {string | undefined} digest GitHub's `asset.digest`, expected `sha256:<64 lowercase hex chars>`
     * @param {string} assetName Only used to make the thrown message useful
     * @returns {string} The bare hex hash
     */
    function parseSha256Digest(digest, assetName) {
        const match = /^sha256:([0-9a-f]{64})$/i.exec(digest ?? '');
        if (!match) {
            throw new Error(
                `Release asset ${assetName} has no verifiable sha256 digest (got ${JSON.stringify(digest ?? null)}) — GitHub's digest format may have changed`
            );
        }
        return match[1];
    }

    /**
     * Found live (2026-08-28, in the desktop main process's own equivalent
     * of this check): `update-release.js`'s `getUpdateInfo()` caches its
     * GitHub releases lookup server-side for 30 minutes, so a client can
     * connect to a server whose cache was populated *between* two PATCH
     * releases cut in quick succession and get confidently told the older
     * one is the newest available — `targetVersion === installedVersion`
     * alone doesn't catch that, since both are real, valid version strings,
     * just not the *same* one. Plain string comparison isn't safe here
     * either once MINOR or PATCH reaches double digits (`"24.10" < "24.9"`
     * as strings) — this compares each dot-separated component as a number.
     *
     * @param {string} a
     * @param {string} b
     * @returns {number} Negative if `a` is older than `b`, positive if newer, 0 if equal
     */
    function compareForkVersions(a, b) {
        const partsA = a.split('.').map(Number);
        const partsB = b.split('.').map(Number);
        for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
            const diff = (partsA[i] ?? 0) - (partsB[i] ?? 0);
            if (diff !== 0) {
                return diff;
            }
        }
        return 0;
    }

    /**
     * `LINUX` (this store's build flag) only means "this is the Electron
     * build" (CLAUDE.md's "Desktop client OS support"), not the actual host
     * OS — the Electron client also runs on Windows now, hence `isHostLinux()`
     * (`src/shared/utils/hostOs.js`). The Linux suffix matches upstream's own
     * `getAssetOfInterest`'s `.AppImage` logic (this file's untouched
     * upstream branch above) — `Dotnet/Update.cs`'s AppImage in-place-swap
     * path and `installForkUpdate`'s `restartVRCX` call below already work
     * unmodified regardless of which asset URL/hash they're given, since
     * `Update.Init(appImagePath)` is already wired up by `installVRCX()`
     * (src-electron/main.js) by the time this can ever run — this function
     * only had the wrong suffix to search for.
     *
     * @param {{ name: string; digest?: string; size: number; downloadUrl: string }[]} assets
     * @param {string} archValue
     * @returns {{ downloadUrl: string; hashString: string; size: number } | null}
     * @throws When a matching asset exists but `parseSha256Digest` rejects its digest
     */
    function getForkAssetOfInterest(assets, archValue) {
        const isRealLinux = isHostLinux();
        const suffix = isRealLinux ? `${archValue}.AppImage` : `win-${archValue}.exe`;
        const asset = assets.find((a) => a.name.endsWith(suffix));
        if (!asset) {
            return null;
        }
        return {
            downloadUrl: asset.downloadUrl,
            hashString: parseSha256Digest(asset.digest, asset.name),
            size: asset.size
        };
    }

    /**
     * @param {{ force?: boolean }} [options]
     */
    async function checkForForkUpdate(options = {}) {
        if (!LINUX || typeof updateService === 'undefined') {
            // Web/CefSharp: no desktop install to update, or not this
            // fork's own branded distribution (§1) — nothing to do.
            return;
        }
        if (!canSelfUpdate.value) {
            forkUpdateStatus.value = 'unsupported';
            return;
        }
        if (!/^\d+\.\d+\.\d+$/.test(installedForkVersion.value)) {
            // A dev/unbuilt run ("VRCX Nightly Build") never matches the
            // fork's real version scheme — same "ignore custom builds"
            // guard upstream's own checkForVRCXUpdate applies for the same
            // reason.
            return;
        }
        if (
            options.repoInput !== undefined &&
            !forkUpdateRepoLocked.value &&
            !(await setForkUpdateRepo(options.repoInput))
        ) {
            return;
        }
        forkUpdateStatus.value = 'checking';
        let info;
        try {
            info = await updateService.getUpdateInfo({ force: options.force });
        } catch (err) {
            forkUpdateStatus.value = 'mismatch-offline';
            forkUpdateError.value = err?.message ?? String(err);
            toast.error(t('message.vrcx_updater.fork_check_failed', { message: forkUpdateError.value }));
            return;
        }
        forkServerVersion.value = info.serverVersion;
        forkUpdateRepoLocked.value = Boolean(info.repoLocked);
        if (info.repo) {
            // Show the repo the server actually used (matters when locked).
            forkUpdateRepoUrl.value = `https://github.com/${info.repo}`;
        }
        if (!info.release) {
            // Nothing published yet under the server's own MINOR — can't
            // tell whether the client is actually up to date, so report the
            // uncertainty rather than silently doing nothing.
            forkUpdateStatus.value = 'mismatch-offline';
            forkUpdateError.value = '';
            toast.error(
                t('message.vrcx_updater.fork_mismatch', {
                    client: installedForkVersion.value,
                    server: info.serverVersion
                })
            );
            return;
        }
        // Compared against the release actually offered, not
        // `info.serverVersion` directly — a client-only PATCH release never
        // needs the server redeployed (CLAUDE.md's "Server/Docker
        // versioning"), so the server can legitimately still be reporting
        // an older PATCH than the newest one published under its own MINOR.
        const targetVersion = info.release.tag.replace(/^v/, '');
        if (targetVersion === installedForkVersion.value) {
            forkUpdateStatus.value = 'in-sync';
            return;
        }
        if (compareForkVersions(targetVersion, installedForkVersion.value) < 0) {
            // A stale server-side cache offering an older release than
            // what's already installed — treat it the same as "in sync"
            // rather than downgrading, since the client is already on
            // something at least as new as what this (temporarily stale)
            // answer can offer.
            forkUpdateStatus.value = 'in-sync';
            return;
        }
        await installForkUpdate(info.release);
    }

    /**
     * @param {{ assets: { name: string; digest?: string; size: number; downloadUrl: string }[] }} release
     */
    async function installForkUpdate(release) {
        if (updateInProgress.value) {
            // Already busy with either update flow (upstream's own or this
            // one) — reusing the same flag keeps the two from racing each
            // other, even though upstream's is permanently dormant today.
            return;
        }
        try {
            updateInProgress.value = true;
            forkUpdateStatus.value = 'installing';
            // Inside the try, not before it: getForkAssetOfInterest throws
            // when a matching asset's digest can't be verified (see its own
            // doc comment) — that's a real failure, not the same "nothing
            // for my platform" case the `!asset` branch below handles, and
            // should surface through the same error path as a download or
            // install failure rather than getting its own copy of it.
            const asset = getForkAssetOfInterest(release.assets, arch.value);
            if (!asset) {
                const isRealLinux = isHostLinux();
                forkUpdateStatus.value = 'mismatch-offline';
                forkUpdateError.value = isRealLinux
                    ? `No matching installer for ${arch.value}.AppImage`
                    : `No matching installer for win-${arch.value}`;
                toast.error(
                    t('message.vrcx_updater.fork_mismatch', {
                        client: installedForkVersion.value,
                        server: forkServerVersion.value
                    })
                );
                return;
            }
            await downloadFileProgress();
            await AppApi.DownloadUpdate(asset.downloadUrl, asset.hashString, asset.size);
            // Windows: Dotnet/Update.cs's Update.Check() only installs the
            // downloaded update.exe on the *next* process start. Linux: the
            // AppImage was already swapped in place synchronously by the
            // DownloadUpdate call above. Either way, nothing is actually
            // running the new version yet — restart now so "fully automatic"
            // actually means installed, not "installed whenever the app next
            // happens to relaunch".
            restartVRCX(true);
        } catch (err) {
            forkUpdateStatus.value = 'mismatch-offline';
            forkUpdateError.value = err?.message ?? String(err);
            toast.error(t('message.vrcx_updater.fork_install_failed', { message: forkUpdateError.value }));
        } finally {
            updateInProgress.value = false;
            updateProgress.value = 0;
        }
    }

    /**
     * @param {string} value
     */
    async function setAutoUpdateVRCX(value) {
        if (value === 'Off') {
            pendingVRCXUpdate.value = false;
        }
        autoUpdateVRCX.value = value;
        await configRepository.setString('VRCX_autoUpdateVRCX', value);
    }
    /**
     * @param {string} value
     */
    function setLatestAppVersion(value) {
        latestAppVersion.value = value;
    }
    /**
     * @param {string} value
     */
    function setBranch(value) {
        branch.value = value;
        configRepository.setString('VRCX_branch', value);
    }

    async function initBranch() {
        if (!appVersion.value) {
            return;
        }
        if (currentVersion.value.includes('VRCX Nightly')) {
            branch.value = 'Nightly';
        } else {
            branch.value = 'Stable';
        }
        await configRepository.setString('VRCX_branch', branch.value);
    }

    async function hasVersionChanged() {
        const lastVersion = await configRepository.getString('VRCX_lastVRCXVersion', '');
        return lastVersion !== currentVersion.value;
    }

    async function markCurrentVersionAsSeen() {
        await configRepository.setString('VRCX_lastVRCXVersion', currentVersion.value);
    }

    async function syncCurrentVersionState() {
        if (await hasVersionChanged()) {
            await markCurrentVersionAsSeen();
            return true;
        }
        return false;
    }

    async function shouldAnnounceCurrentVersion() {
        // Fork (VRCX-Headless): every fork client announces its changes through
        // ChangelogDialog.vue (fork and upstream releases, seen per account).
        // Upstream's check compares VRCX_lastVRCXVersion, which the web
        // ("VRCX 2026.11.14") and desktop ("VRCX 20261114.16.0") clients write in
        // different formats to the same shared setting, so it announced again
        // after every switch between them. The caller's `else` still records it.
        if (forkAnnouncesChangelog) {
            return false;
        }
        if (branch.value !== 'Stable' || !isRecognizedStableReleaseVersion()) {
            return false;
        }
        const lastVersion = await configRepository.getString('VRCX_lastVRCXVersion', '');
        return Boolean(lastVersion) && lastVersion !== currentVersion.value;
    }

    function isRecognizedStableReleaseVersion() {
        return Boolean(normalizeReleaseVersion(currentVersion.value));
    }

    /**
     * @returns {Promise<boolean>}
     */
    async function showWhatsNewDialog() {
        const release = getWhatsNewRelease(currentVersion.value);

        if (!release) {
            whatsNewDialog.value = emptyWhatsNewDialog();
            return false;
        }

        whatsNewDialog.value = {
            visible: true,
            titleKey: release.titleKey,
            subtitleKey: release.subtitleKey,
            items: release.items.map((item) => ({ ...item }))
        };

        return true;
    }

    // function showLatestWhatsNewDialog() {
    //     const release = getLatestWhatsNewRelease();

    //     if (!release) {
    //         return false;
    //     }

    //     whatsNewDialog.value = {
    //         visible: true,
    //         titleKey: release.titleKey,
    //         subtitleKey: release.subtitleKey,
    //         items: release.items.map((item) => ({ ...item }))
    //     };

    //     return true;
    // }

    function closeWhatsNewDialog() {
        whatsNewDialog.value.visible = false;
    }

    async function openChangeLogDialogOnly() {
        changeLogDialog.value.visible = true;
        // Fork: the dialog renders the bundled CHANGELOG.md, so there is
        // nothing to fetch. Upstream's api0.vrcx.app channel is not this
        // fork's release channel and is disabled on every build anyway.
        if (noUpdater.value) {
            return;
        }
        if (!changeLogDialog.value.buildName || !changeLogDialog.value.changeLog) {
            await checkForVRCXUpdate();
        }
    }
    async function loadVrcxId() {
        if (!vrcxId.value) {
            vrcxId.value = crypto.randomUUID();
            await configRepository.setString('VRCX_id', vrcxId.value);
        }
    }
    function getAssetOfInterest(assets) {
        let downloadUrl = '';
        let hashString = '';
        let size = 0;
        for (const asset of assets) {
            if (asset.state !== 'uploaded') {
                continue;
            }
            if (
                WINDOWS &&
                (asset.name.endsWith('Setup_x64.exe') || asset.name.endsWith('Setup.exe')) &&
                (asset.content_type === 'application/x-msdownload' ||
                    asset.content_type === 'application/x-msdos-program')
            ) {
                downloadUrl = asset.browser_download_url;
                if (asset.digest && asset.digest.startsWith('sha256:')) {
                    hashString = asset.digest.replace('sha256:', '');
                }
                size = asset.size;
                break;
            }
            if (
                LINUX &&
                asset.name.endsWith(`${arch.value}.AppImage`) &&
                asset.content_type === 'application/octet-stream'
            ) {
                downloadUrl = asset.browser_download_url;
                if (asset.digest && asset.digest.startsWith('sha256:')) {
                    hashString = asset.digest.replace('sha256:', '');
                }
                size = asset.size;
                break;
            }
        }
        return { downloadUrl, hashString, size };
    }
    async function checkForVRCXUpdate() {
        if (
            !currentVersion.value ||
            currentVersion.value === 'VRCX Nightly Build' ||
            currentVersion.value === 'VRCX Build'
        ) {
            // ignore custom builds
            return false;
        }
        if (branch.value === 'Beta') {
            // move Beta users to stable
            setBranch('Stable');
        }
        if (typeof branches[branch.value] === 'undefined') {
            // handle invalid branch
            setBranch('Stable');
        }
        const url = branches[branch.value].urlLatest;
        checkingForVRCXUpdate.value = true;
        let response;
        let json;
        try {
            response = await webApiService.execute({
                url,
                method: 'GET',
                headers: {
                    'VRCX-ID': vrcxId.value
                }
            });
            json = JSON.parse(response.data);
        } catch (error) {
            console.error('Failed to check for VRCX update', error);
            return false;
        } finally {
            checkingForVRCXUpdate.value = false;
        }
        if (response.status !== 200) {
            toast.error(
                t('message.vrcx_updater.failed', {
                    message: `${response.status} ${response.data}`
                })
            );
            return false;
        }
        pendingVRCXUpdate.value = false;
        logWebRequest('[EXTERNAL GET]', url, `(${response.status})`, json);
        if (json === Object(json) && json.name && json.published_at) {
            changeLogDialog.value.buildName = json.name;
            changeLogDialog.value.changeLog = changeLogRemoveLinks(json.body);
            const releaseName = json.name;
            setLatestAppVersion(releaseName);
            VRCXUpdateDialog.value.updatePendingIsLatest = false;
            if (autoUpdateVRCX.value === 'Off') {
                return true;
            }
            if (releaseName === pendingVRCXInstall.value) {
                // update already downloaded
                VRCXUpdateDialog.value.updatePendingIsLatest = true;
            } else if (releaseName > currentVersion.value) {
                const { downloadUrl, hashString, size } = getAssetOfInterest(json.assets);
                if (!downloadUrl) {
                    return true;
                }
                pendingVRCXUpdate.value = true;
                if (updateToastRelease.value !== releaseName) {
                    updateToastRelease.value = releaseName;
                    toast(t('nav_menu.update_available'), {
                        description: releaseName,
                        duration: 5000,
                        action: {
                            label: t('nav_menu.update'),
                            onClick: () => showVRCXUpdateDialog()
                        }
                    });
                }
                if (autoUpdateVRCX.value === 'Notify') {
                    // this.showVRCXUpdateDialog();
                } else if (autoUpdateVRCX.value === 'Auto Download') {
                    await downloadVRCXUpdate(downloadUrl, hashString, size, releaseName);
                }
            }
            return true;
        }
        return false;
    }
    async function showVRCXUpdateDialog() {
        const D = VRCXUpdateDialog.value;
        D.visible = true;
        D.updatePendingIsLatest = false;
        D.updatePending = await AppApi.CheckForUpdateExe();
        if (updateInProgress.value) {
            return;
        }
        await loadBranchVersions();
    }

    async function loadBranchVersions() {
        const D = VRCXUpdateDialog.value;
        const url = branches[branch.value].urlReleases;
        checkingForVRCXUpdate.value = true;
        let response;
        let json;
        try {
            response = await webApiService.execute({
                url,
                method: 'GET',
                headers: {
                    'VRCX-ID': vrcxId.value
                }
            });
            json = JSON.parse(response.data);
        } catch (error) {
            console.error('Failed to check for VRCX update', error);
            return;
        } finally {
            checkingForVRCXUpdate.value = false;
        }
        if (response.status !== 200) {
            toast.error(
                t('message.vrcx_updater.failed', {
                    message: `${response.status} ${response.data}`
                })
            );
            return;
        }
        logWebRequest('[EXTERNAL GET]', url, `(${response.status})`, json);
        const releases = [];
        if (typeof json !== 'object' || json.message) {
            toast.error(
                t('message.vrcx_updater.failed', {
                    message: json.message
                })
            );
            return;
        }
        for (const release of json) {
            if (release.prerelease) {
                continue;
            }
            assetLoop: for (const asset of release.assets) {
                if (asset.state === 'uploaded') {
                    releases.push(release);
                    break assetLoop;
                }
            }
        }
        D.releases = releases;
        D.release = releases[0]?.name ?? '';
        VRCXUpdateDialog.value.updatePendingIsLatest = false;
        if (D.release === pendingVRCXInstall.value) {
            // update already downloaded and latest version
            VRCXUpdateDialog.value.updatePendingIsLatest = true;
        }
        setBranch(branch.value);
    }
    async function downloadVRCXUpdate(downloadUrl, hashString, size, releaseName) {
        if (updateInProgress.value) {
            return;
        }
        try {
            updateInProgress.value = true;
            await downloadFileProgress();
            await AppApi.DownloadUpdate(downloadUrl, hashString, size);
            pendingVRCXInstall.value = releaseName;
        } catch (err) {
            console.error(err);
            toast.error(`${t('message.vrcx_updater.failed_install')} ${err}`);
        } finally {
            updateInProgress.value = false;
            updateProgress.value = 0;
        }
    }
    async function downloadFileProgress() {
        updateProgress.value = await AppApi.CheckUpdateProgress();
        if (updateInProgress.value) {
            setTimeout(() => downloadFileProgress(), 150);
        }
    }
    function installVRCXUpdate() {
        for (const release of VRCXUpdateDialog.value.releases) {
            if (release.name !== VRCXUpdateDialog.value.release) {
                continue;
            }
            const { downloadUrl, hashString, size } = getAssetOfInterest(release.assets);
            if (!downloadUrl) {
                return;
            }
            const releaseName = release.name;
            downloadVRCXUpdate(downloadUrl, hashString, size, releaseName);
            break;
        }
    }
    async function showChangeLogDialog(options = {}) {
        const { prefetch = false } = options;

        // Fork: the dialog renders the bundled CHANGELOG.md, so there is
        // nothing to fetch. Upstream's api0.vrcx.app channel is not this
        // fork's release channel and is disabled on every build anyway.
        if (noUpdater.value) {
            changeLogDialog.value.visible = true;
            return { shown: true, checkedForUpdates: false };
        }

        if (prefetch) {
            const loaded = await ensureChangeLogReady();
            if (!loaded) {
                return { shown: false, checkedForUpdates: true };
            }
            changeLogDialog.value.visible = true;
            return { shown: true, checkedForUpdates: true };
        }

        changeLogDialog.value.visible = true;
        void ensureChangeLogReady();
        return { shown: true, checkedForUpdates: true };
    }

    async function ensureChangeLogReady() {
        if (changeLogDialog.value.buildName && changeLogDialog.value.changeLog) {
            return true;
        }
        return checkForVRCXUpdate();
    }
    function restartVRCX(isUpgrade) {
        if (!LINUX) {
            AppApi.RestartApplication(isUpgrade);
        } else {
            window.electron.restartApp(isUpgrade);
        }
    }
    function updateProgressText() {
        if (updateProgress.value === 100) {
            return t('message.vrcx_updater.checking_hash');
        }
        return `${updateProgress.value}%`;
    }
    async function cancelUpdate() {
        await AppApi.CancelUpdate();
        updateInProgress.value = false;
        updateProgress.value = 0;
    }

    initVRCXUpdaterSettings();

    return {
        appVersion,
        upstreamVersion,
        autoUpdateVRCX,
        latestAppVersion,
        branch,
        currentVersion,
        vrcxId,
        checkingForVRCXUpdate,
        VRCXUpdateDialog,
        changeLogDialog,
        whatsNewDialog,
        pendingVRCXUpdate,
        pendingVRCXInstall,
        updateInProgress,
        updateProgress,
        noUpdater,

        setAutoUpdateVRCX,
        setBranch,

        showWhatsNewDialog,
        closeWhatsNewDialog,
        openChangeLogDialogOnly,
        checkForVRCXUpdate,
        loadBranchVersions,
        installVRCXUpdate,
        showVRCXUpdateDialog,
        showChangeLogDialog,
        restartVRCX,
        updateProgressText,
        cancelUpdate,

        forkUpdateStatus,
        forkServerVersion,
        forkUpdateError,
        forkUpdateRepoUrl,
        forkUpdateRepoLocked,
        setForkUpdateRepo,
        installedForkVersion,
        checkForForkUpdate,
        canSelfUpdate
    };
});
