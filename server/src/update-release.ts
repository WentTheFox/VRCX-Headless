/**
 * The server-driven half of the desktop client's own updater (as opposed to
 * `update-check.ts`, which answers a *different* question — "has upstream
 * VRCX cut a release we haven't synced to yet"). This module answers "what's
 * the newest published fork release compatible with *this server*" — the
 * desktop client compares that against its own installed version and
 * updates itself to match, so a client never drifts ahead of or behind the
 * specific server it's connected to. See CLAUDE.md's desktop-updater
 * write-up for the full design.
 *
 * "Compatible" means same MAJOR (VRCX base) and MINOR (server release) —
 * not an exact version match. CLAUDE.md's versioning scheme reserves MINOR
 * bumps for changes that need this server itself redeployed, and PATCH
 * bumps for client-only changes that don't; a running server's own PATCH
 * can therefore legitimately lag behind the newest one published under its
 * MINOR (nobody had to redeploy the server for a client-only release), and
 * clients should still be offered that newer PATCH. A MINOR mismatch is a
 * different situation entirely — it means the server itself was rebuilt —
 * and is handled the same way it always was: the client just checks again
 * against whatever MINOR the (new) server reports.
 *
 * Lists releases rather than looking up one exact tag, and picks the
 * highest PATCH whose tag starts with this server's `<major>.<minor>.`
 * prefix. A prefix with no match at all (nothing published yet under this
 * MINOR — expected right after a version bump, before the draft release,
 * CLAUDE.md §10, has been published by hand) is expected and harmless; the
 * client just reports "can't check right now" rather than erroring.
 */
import { githubGet } from './github-api.ts';
import { buildServerVersion, readForkMinorVersion, readForkVersion, readVersion } from './globals.ts';
import { log } from './log.ts';

// The server's own version only changes on a restart after a redeploy, so a
// cached answer can live a while — this just needs to avoid a fresh GitHub
// API hit on every single desktop client connect/server-switch, which per
// CLAUDE.md's trigger design happens often.
const CACHE_TTL_MS = 30 * 60 * 1000;

export const DEFAULT_FORK_REPO = 'WentTheFox/VRCX-Headless';
const MAX_CACHED_REPOS = 20;

/**
 * Accepts `owner/name`, or a GitHub URL (`https://github.com/owner/name`,
 * optionally with `.git`, a trailing slash or deeper path), and returns the
 * canonical `owner/name` — or `null` if it isn't a valid GitHub repo
 * reference. The result is interpolated into an API path, so this is also
 * the validation that keeps arbitrary client input out of it.
 */
export function parseRepoSlug(input: unknown): string | null {
    if (typeof input !== 'string') {
        return null;
    }
    const match = input
        .trim()
        .match(
            /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/
        );
    if (!match || match[1] === '.' || match[1] === '..') {
        return null;
    }
    if (match[2] === '.' || match[2] === '..') {
        return null;
    }
    return `${match[1]}/${match[2]}`;
}

/**
 * The setting Settings → Fork Update writes. The server reads it only when
 * the operator sets `VRCX_ALLOW_CLIENT_UPDATE_REPO=1`: otherwise any signed-in
 * client could point every desktop that updates from this server at another
 * repository's installers.
 */
export const REPO_CONFIG_KEY = 'VRCX_forkUpdateRepo';

/** Whether clients may choose the update repository (`VRCX_ALLOW_CLIENT_UPDATE_REPO=1`). */
export function isClientUpdateRepoAllowed(): boolean {
    return process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO === '1';
}

/**
 * Throws if `VRCX_UPDATE_REPO` is set but isn't a GitHub repo — called at
 * `serve` startup so a typo fails loudly instead of surfacing later.
 */
export function assertUpdateRepoEnv() {
    const raw = process.env.VRCX_UPDATE_REPO;
    if (raw && !parseRepoSlug(raw)) {
        throw new Error(`VRCX_UPDATE_REPO is not a valid GitHub repository: ${raw}`);
    }
}

/**
 * Which repo this server checks for releases, and whether clients may change
 * it: `VRCX_UPDATE_REPO` wins and is locked; with
 * `VRCX_ALLOW_CLIENT_UPDATE_REPO=1` the shared `VRCX_forkUpdateRepo` value
 * (or this fork) is used and unlocked; otherwise this fork, locked, and the
 * stored value is not read. A set-but-invalid value throws rather than
 * silently falling back.
 */
export async function resolveRepo(): Promise<{ repo: string; locked: boolean }> {
    assertUpdateRepoEnv();
    if (process.env.VRCX_UPDATE_REPO) {
        return {
            repo: parseRepoSlug(process.env.VRCX_UPDATE_REPO),
            locked: true
        };
    }
    if (!isClientUpdateRepoAllowed()) {
        return { repo: DEFAULT_FORK_REPO, locked: true };
    }
    // Lazy: config.js needs the SQLite shim installed first (db.ts).
    const { default: configRepository } = await import('../../vrcx-patched/src/services/config.js');
    const saved = await configRepository.getString(REPO_CONFIG_KEY, '');
    if (saved && !parseRepoSlug(saved)) {
        throw new Error(`Saved update repository is not a valid GitHub repository: ${saved}`);
    }
    return {
        repo: saved ? parseRepoSlug(saved) : DEFAULT_FORK_REPO,
        locked: false
    };
}

/**
 * Tells the operator at start that a repository a client stored earlier is
 * no longer used, and how to keep using it. The stored value is left alone so
 * either choice still works.
 */
export async function warnIgnoredUpdateRepo(configRepository: {
    getString: (key: string, defaultValue?: string) => Promise<string>;
}): Promise<void> {
    const saved = await ignoredUpdateRepo(configRepository);
    if (!saved) {
        return;
    }
    log.warn('Ignoring the update repository stored in Settings; the operator now chooses it', {
        stored: saved,
        using: process.env.VRCX_UPDATE_REPO ? parseRepoSlug(process.env.VRCX_UPDATE_REPO) : DEFAULT_FORK_REPO,
        adopt: `set VRCX_UPDATE_REPO=${parseRepoSlug(saved) ?? saved}`,
        restore: 'set VRCX_ALLOW_CLIENT_UPDATE_REPO=1 to let clients choose it again'
    });
}

/** The update repository a client stored that this server does not follow, or null. */
export async function ignoredUpdateRepo(configRepository: {
    getString: (key: string, defaultValue?: string) => Promise<string>;
}): Promise<string | null> {
    if (isClientUpdateRepoAllowed()) {
        return null;
    }
    return (await configRepository.getString(REPO_CONFIG_KEY, '')) || null;
}

/** Keyed by `repo|prefix` */
const cache: Map<string, { release: Record<string, any> | null; at: number }> = new Map();

/** Forgets every cached answer, so the next lookup asks GitHub again. */
export function forgetCachedReleases() {
    cache.clear();
}

/**
 * @param data Raw GitHub release object
 */
function normalizeRelease(data: Record<string, any>): {
    tag: string;
    htmlUrl: string;
    publishedAt: string;
    assets: { name: string; contentType: string; size: number; digest: string | undefined; downloadUrl: string }[];
} {
    return {
        tag: data.tag_name,
        htmlUrl: data.html_url,
        publishedAt: data.published_at,
        assets: (data.assets ?? [])
            .filter((asset) => asset.state === 'uploaded')
            .map((asset) => ({
                name: asset.name,
                contentType: asset.content_type,
                size: asset.size,
                digest: asset.digest,
                downloadUrl: asset.browser_download_url
            }))
    };
}

/**
 * @param repo `owner/name`
 * @param prefix E.g. `v20260718.20.`
 * @returns The raw GitHub release object with the
 * highest PATCH matching `prefix`, or `null` if none do
 */
async function findLatestReleaseForMinor(repo: string, prefix: string): Promise<Record<string, any> | null> {
    // GitHub's default page size (30) comfortably covers "every release
    // ever published under one MINOR" for the foreseeable release cadence;
    // an unauthenticated request also can't see drafts, so an
    // in-progress-but-unpublished release for this MINOR is correctly
    // invisible here too, same as the old exact-tag lookup's 404 case.
    const releases = await githubGet(`/repos/${repo}/releases`);
    let best = null;
    let bestPatch = -1;
    for (const release of releases) {
        const tag = String(release.tag_name ?? '');
        if (!tag.startsWith(prefix)) {
            continue;
        }
        const patch = Number.parseInt(tag.slice(prefix.length), 10);
        if (Number.isFinite(patch) && patch > bestPatch) {
            best = release;
            bestPatch = patch;
        }
    }
    return best;
}

/**
 * @param [options] `force` bypasses the cache — used
 *   by the Settings page's manual "Retry" action (CLAUDE.md's desktop
 *   updater write-up) so a retry after a transient failure doesn't have to
 *   wait out the full TTL.
 */
export async function getUpdateInfo({ force = false }: { force?: boolean } = {}): Promise<{
    serverVersion: string;
    release: ReturnType<typeof normalizeRelease> | null;
    repo: string;
    repoLocked: boolean;
}> {
    const { repo: repoSlug, locked } = await resolveRepo();
    const forkVersion = readForkVersion();
    const vrcxVersion = readVersion();
    const serverVersion = buildServerVersion(forkVersion, vrcxVersion);
    const prefix = `v${vrcxVersion.replaceAll('.', '')}.${readForkMinorVersion(forkVersion)}.`;

    const cacheKey = `${repoSlug}|${prefix}`;
    const hit = cache.get(cacheKey);
    if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
        return {
            serverVersion,
            release: hit.release as ReturnType<typeof normalizeRelease> | null,
            repo: repoSlug,
            repoLocked: locked
        };
    }

    let release = null;
    try {
        const data = await findLatestReleaseForMinor(repoSlug, prefix);
        if (data) {
            release = normalizeRelease(data);
        }
    } catch {
        // Network hiccup — "nothing to offer" rather than an error the
        // caller has to special-case.
    }

    if (cache.size >= MAX_CACHED_REPOS && !cache.has(cacheKey)) {
        cache.delete(cache.keys().next().value);
    }
    cache.set(cacheKey, { release, at: Date.now() });
    return { serverVersion, release, repo: repoSlug, repoLocked: locked };
}
