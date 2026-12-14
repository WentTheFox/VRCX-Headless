/**
 * Fork (VRCX-Headless): the server-driven desktop updater, as a composable the
 * VRCX updater store calls once from its setup. Moved out of
 * `src/stores/vrcxUpdater.js` unchanged (AGENTS.md §2, invariant 7); the store
 * passes in the state it shares with upstream's update flow.
 */
import { computed, ref } from 'vue';
import { toast } from 'vue-sonner';

import { links } from '../shared/constants';
import { isHostLinux } from '../shared/utils/hostOs.js';

import configRepository from '../services/config';

/**
 * @param {{
 *     t: (key: string, values?: object) => string;
 *     currentVersion: import('vue').ComputedRef<string>;
 *     arch: import('vue').Ref<string>;
 *     updateInProgress: import('vue').Ref<boolean>;
 *     updateProgress: import('vue').Ref<number>;
 *     downloadFileProgress: () => Promise<void>;
 *     restartVRCX: (isUpgrade: boolean) => void;
 * }} store
 */
export function useForkUpdater({
    t,
    currentVersion,
    arch,
    updateInProgress,
    updateProgress,
    downloadFileProgress,
    restartVRCX
}) {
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
    // operator sets VRCX_UPDATE_REPO, or unless they set
    // VRCX_ALLOW_CLIENT_UPDATE_REPO=1.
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

    // Whether forkUpdateRepoLocked and forkUpdateRepoUrl come from the
    // server's answer rather than a guess from the stored value.
    let forkRepoStateKnown = false;

    /**
     * A desktop client connected to a server, which alone decides the
     * repository. Local mode asks GitHub directly, uncached, for a fixed one.
     */
    function isServerRepoSource() {
        return LINUX && typeof updateService !== 'undefined' && window.vrcxDesktopAgent?.mode !== 'local';
    }

    /**
     * @param {{ repo?: string; repoLocked?: boolean } | undefined} info
     */
    function applyForkRepoInfo(info) {
        if (!info || typeof info.repoLocked !== 'boolean') {
            return;
        }
        forkUpdateRepoLocked.value = info.repoLocked;
        if (info.repo) {
            // Show the repo the server actually uses, not one it ignores.
            forkUpdateRepoUrl.value = `https://github.com/${info.repo}`;
        }
        forkRepoStateKnown = true;
    }

    async function learnForkRepoState() {
        try {
            applyForkRepoInfo(await updateService.getUpdateInfo());
        } catch {
            // Unknown for now; Check Now asks again before writing.
        }
    }

    async function loadForkUpdateRepo() {
        if (LINUX && window.vrcxDesktopAgent?.mode === 'local') {
            // Local mode installs only this build's own releases, so a
            // typed repository would be saved and then ignored.
            forkUpdateRepoUrl.value = defaultForkRepoUrl;
            forkUpdateRepoLocked.value = true;
            forkRepoStateKnown = true;
            return;
        }
        if (isServerRepoSource()) {
            // Learn whether the server lets clients choose before showing a
            // stored value: a locked server keeps it but ignores it.
            await learnForkRepoState();
            if (forkRepoStateKnown) {
                return;
            }
        }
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
     * @returns {Promise<boolean>} False if the input isn't a GitHub repo or the server refused it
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
        const previousUrl = forkUpdateRepoUrl.value;
        forkUpdateRepoUrl.value = `https://github.com/${slug}`;
        try {
            await configRepository.setString(FORK_REPO_CONFIG_KEY, isDefault ? '' : slug);
        } catch (err) {
            // The server refuses this write unless its operator lets clients
            // choose the repository.
            forkUpdateRepoUrl.value = previousUrl;
            const message = err instanceof Error ? err.message : String(err);
            toast.error(t('message.vrcx_updater.fork_repo_refused', { message }));
            return false;
        }
        return true;
    }

    /**
     * Settings' Check Now passes its repository field. Writes it only when the
     * server lets clients choose and it differs from the repo in effect, so an
     * unchanged field never meets a server that refuses the write.
     *
     * @param {string} input
     * @returns {Promise<boolean>} False if the check should not go ahead
     */
    async function applyForkRepoInput(input) {
        if (!forkRepoStateKnown && isServerRepoSource()) {
            await learnForkRepoState();
        }
        if (forkUpdateRepoLocked.value) {
            // The check runs against the server's repository.
            return true;
        }
        const slug = parseForkRepo(input);
        const current = parseForkRepo(forkUpdateRepoUrl.value);
        if (slug && current && slug.toLowerCase() === current.toLowerCase()) {
            return true;
        }
        return setForkUpdateRepo(input);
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
        if (options.repoInput !== undefined && !(await applyForkRepoInput(options.repoInput))) {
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
        applyForkRepoInfo(info);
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

    return {
        forkUpdateStatus,
        canSelfUpdate,
        forkServerVersion,
        forkUpdateError,
        forkUpdateRepoUrl,
        forkUpdateRepoLocked,
        setForkUpdateRepo,
        installedForkVersion,
        checkForForkUpdate,
        installForkUpdate
    };
}
