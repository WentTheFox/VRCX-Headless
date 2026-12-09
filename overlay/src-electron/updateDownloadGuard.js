// Fork addition: decides whether an AppApiElectron.DownloadUpdate call may run.
//
// DownloadUpdate downloads whatever URL it is given, checks it against a hash
// it is also given, and installs it with no further confirmation. Both values
// come from the headless server (the pre-window updater's GET
// /api/update-info, the Settings page's `update` RPC), or arrive over the
// agent channel, which forwards any native call. Over a plain-HTTP server
// connection anyone who can answer for the server's address can supply both,
// so the hash proves nothing about where the file came from.
//
// main.js runs this before every DownloadUpdate, whichever path calls it:
//
// - The URL must be a GitHub release download over https
//   (https://github.com/<owner>/<repo>/releases/download/<tag>/<file>), so
//   the file itself always comes from GitHub over TLS.
// - The file must be this platform's installer or AppImage, and the tag must
//   not be older than the installed version (no downgrades).
// - Over a plain-HTTP connection to a server that is not on this machine,
//   the repository must be this build's own (DEFAULT_UPDATE_REPO). A custom
//   update repository is still honoured when the server connection is https
//   or loopback, where the answer can only have come from the real server.
//
// With those rules, the most an answerer on a plain-HTTP network can do is
// have the client install a real, newer release of the fork's own repository
// for its platform, which is what the updater does anyway.

/** This build's own release repository; kept equal to src/shared/constants/link.js and server/src/update-release.js. */
const DEFAULT_UPDATE_REPO = 'WentTheFox/VRCX-Headless';

const RELEASE_DOWNLOAD_URL =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/?#]+)\/([^/?#]+)$/;

/**
 * True when the server connection is authenticated by TLS, or never leaves
 * this machine.
 *
 * @param {string | null | undefined} serverUrl
 * @returns {boolean}
 */
function isTrustedServerConnection(serverUrl) {
    let url;
    try {
        url = new URL(String(serverUrl ?? ''));
    } catch {
        return false;
    }
    if (url.protocol === 'https:') {
        return true;
    }
    if (url.protocol !== 'http:') {
        return false;
    }
    const host = url.hostname.toLowerCase();
    return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);
}

/**
 * The file-name suffix of the release asset this client installs, or null
 * where self-update isn't supported. Mirrors the suffixes main.js's
 * pre-window updater and src/stores/vrcxUpdaterFork.js's getForkAssetOfInterest
 * pick.
 *
 * @param {string} platform Process.platform
 * @param {string} arch Process.arch
 * @returns {string | null}
 */
function updateAssetSuffix(platform, arch) {
    if (platform === 'win32') {
        return `win-${arch}.exe`;
    }
    if (platform === 'linux') {
        return `${arch}.AppImage`;
    }
    return null;
}

/**
 * Compares dot-separated numeric versions (`20261114.14.0`) component by
 * component. main.js's pre-window updater uses this same function (as
 * `compareForkVersions`; its doc comment there says why not a string
 * compare), so the updater and this guard cannot disagree about which
 * release is newer.
 *
 * @param {string} a
 * @param {string} b
 * @returns {number} Negative if `a` is older than `b`
 */
function compareVersions(a, b) {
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
 * Throws, with a message fit for the update log or an error toast, when a
 * DownloadUpdate call must not run.
 *
 * @param {{
 *     downloadUrl: unknown;
 *     serverUrl: string | null | undefined;
 *     installedVersion: string;
 *     platform: string;
 *     arch: string;
 *     defaultRepo?: string;
 * }} options
 * @returns {{ repo: string; tag: string; fileName: string }}
 */
function assertUpdateDownloadAllowed({
    downloadUrl,
    serverUrl,
    installedVersion,
    platform,
    arch,
    defaultRepo = DEFAULT_UPDATE_REPO
}) {
    const match = RELEASE_DOWNLOAD_URL.exec(typeof downloadUrl === 'string' ? downloadUrl : '');
    if (!match) {
        throw new Error(
            `Refusing update download: ${JSON.stringify(downloadUrl)} is not an https GitHub release download URL`
        );
    }
    const [, owner, name, rawTag, rawFileName] = match;
    const repo = `${owner}/${name}`;
    let tag;
    let fileName;
    try {
        tag = decodeURIComponent(rawTag);
        fileName = decodeURIComponent(rawFileName);
    } catch {
        throw new Error(`Refusing update download: malformed release URL ${downloadUrl}`);
    }
    if (/[/\\]/.test(fileName) || fileName.startsWith('.')) {
        throw new Error(`Refusing update download: malformed release URL ${downloadUrl}`);
    }
    const suffix = updateAssetSuffix(platform, arch);
    if (!suffix || !fileName.endsWith(suffix)) {
        throw new Error(
            `Refusing update download: ${fileName} is not the ${suffix ?? 'supported'} asset for this platform`
        );
    }
    const targetVersion = tag.replace(/^v/, '');
    if (!/^\d+(\.\d+)*$/.test(targetVersion)) {
        throw new Error(`Refusing update download: release tag ${tag} is not a version`);
    }
    if (compareVersions(targetVersion, installedVersion) < 0) {
        throw new Error(
            `Refusing update download: release ${targetVersion} is older than the installed ${installedVersion}`
        );
    }
    if (!isTrustedServerConnection(serverUrl) && repo.toLowerCase() !== defaultRepo.toLowerCase()) {
        throw new Error(
            `Refusing update download from ${repo}: the server connection is plain HTTP, so only ${defaultRepo} releases are installed. Connect to the server over https to use a custom update repository.`
        );
    }
    return { repo, tag, fileName };
}

module.exports = {
    DEFAULT_UPDATE_REPO,
    isTrustedServerConnection,
    updateAssetSuffix,
    compareVersions,
    assertUpdateDownloadAllowed
};
