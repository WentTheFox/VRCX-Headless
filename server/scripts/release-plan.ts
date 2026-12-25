#!/usr/bin/env node
/**
 * Release planner (fork-owned tooling, not part of the running server).
 *
 * Decides the next fork version and the changelog entries from the **changed
 * files** between the last fork tag and HEAD, not from commit message types:
 * a PR author does not have to know whether their change reaches the server,
 * and a prose commit subject is enough for the changelog.
 *
 * The rule (docs/release.md's MINOR/PATCH):
 *
 * - MINOR when anything the running server executes changed, because the container has to be redeployed for the release
 *   to take effect;
 * - PATCH when only client code changed (components, views, `src-electron`, `Dotnet`, the client shims, the Home
 *   Assistant integration), because the server does not have to be redeployed: the browser bundle and the desktop
 *   client update themselves, and HACS updates the integration;
 * - A new VRCX base (`vrcx/Version` differs from the last tag's date) restarts the counter at `<new-date>.1.0`;
 * - Documentation, tests and release tooling do not need a release at all.
 *
 * Upstream's files live in the vrcx submodule, so a commit changes them only
 * through `patches/<topic>/<name>.patch`, `overlay/<path>` or the pin (the
 * `vrcx` gitlink). A patch counts as the upstream paths its diff touches, an
 * overlay file as its path under overlay/, and moving the pin as a server
 * change: the server runs upstream's code.
 *
 * Classification defaults to **server** for anything not on the explicit
 * client or ignored list. That asymmetry is deliberate: an unnecessary MINOR
 * bump only costs a redeploy, while a wrong PATCH publishes a web bundle and a
 * desktop client that expect server code nobody is running. New client-only
 * directories must be added to `CLIENT_ONLY_PATTERNS`; they must never be
 * added speculatively, because if the server imports a file marked client-only
 * the release would ship without the server it needs.
 *
 * Changelog entries are grouped by pull request when a token is available
 * (`GITHUB_TOKEN`/`GH_TOKEN` plus `GITHUB_REPOSITORY`, which Actions provides),
 * so the notes name the merged PR and link its author's profile. Without one
 * (local runs, tests) the commits themselves are listed instead. GitHub only
 * associates a commit with a PR that was *merged*; when that lookup finds
 * nothing, the merge commit that brought the commit in is read for its
 * `Merge pull request #N` subject, so a PR closed before its merge is still
 * credited (see `mergePullRequestNumber`).
 *
 * Usage (from the repo root):
 *
 * Node server/scripts/release-plan.ts                  plan between the last tag and HEAD
 * node server/scripts/release-plan.ts --json           the same as machine-readable JSON
 * node server/scripts/release-plan.ts --write          plan, then write CHANGELOG.md + server/VERSION
 * node server/scripts/release-plan.ts --notes v20261114.13.0
 * print one release's changelog section
 *
 * Options: `--from <tag>`, `--to <ref>`, `--date <YYYY-MM-DD>`, `--no-prs`
 * (list commits instead of looking up their pull requests).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();

/**
 * Upstream, for `--exclude-upstream`: commits reachable from its `master` are
 * VRCX's, not this fork's, so they must not appear in the fork changelog. A
 * sync to `master` HEAD without a new `Version` has no other way to tell them
 * apart from fork commits.
 */
const UPSTREAM_URL = process.env.VRCX_UPSTREAM_URL || 'https://github.com/vrcx-team/VRCX.git';

/** Fork tags only: `v<8-digit date>.<minor>.<patch>`. Upstream's `v2026.11.14` tags must not match. */
const FORK_TAG_RE = /^v(\d{8})\.(\d+)\.(\d+)$/;

/** Anything under these is not part of the running app: docs, tests, CI, release tooling. */
const IGNORED_PATTERNS = [
    /\.md$/i, // README/AGENTS/docs/CHANGELOG and any other prose
    /^docs\//,
    /^\.github\//,
    /^build-scripts\//, // builds images and installers; takes effect on the next release anyway
    /^packaging\//, // the Arch package: repackages a finished release, built by WentTheFox/pacman-repo
    /^server\/scripts\//, // this planner and check-deps.ts: tooling, never imported by the server
    /^server\/VERSION$/, // release bookkeeping
    /^pyproject\.toml$/, // the Home Assistant integration's test and lint settings
    /^\.(?:gitignore|gitattributes|editorconfig|vscode|idea)\b/,
    /^(?:oxlint|vitest|vite)\.config\./,
    /^vitest\.setup\./,
    /^pnpm-workspace\.yaml$/,
    // Reordered or extended only together with the patch files themselves,
    // which are classified by what they touch.
    /^patches\/series$/,
    /(?:^|\/)(?:__tests__|__mocks__|test|tests)\//,
    /\.(?:test|spec)\.[cm]?[jt]s$/,
    // The fork's root tooling: the image never copies or loads any of it.
    /^scripts\//, // patch queue, hooks, coverage and format checks
    /^\.githooks\//, // local pre-commit / pre-push hooks
    // The fork's typecheck configs. Upstream's tsconfig.app/node/checkjs.json
    // share these paths after patch expansion and feed Vite's transform, so
    // they stay unmatched and count as a change. Upstream's plain
    // tsconfig.json matches too, on purpose: it holds only project references
    // and `paths`, which neither Vite config nor the server's resolver reads
    // (both alias through `server/aliases.ts` and Vite's `resolve.alias`), so a
    // patch to it changes nothing that ships.
    /^tsconfig(?:\.(?!app\.|node\.|checkjs\.)[\w-]+)?\.json$/,
    /^knip\.(?:json|ts)$/, // unused-code checker config
    /^\.dependency-cruiser\.[cm]?js$/, // import-boundary checker config
    /^server\/vitest(?:\.[\w-]+)?\.config\.ts$/, // test runner config
    /\.d\.ts$/ // declarations: erased, never executed
];

/**
 * Wire modules: both ends of the client/server protocol. They count as server
 * changes even under client paths, because a PATCH would let a client speak a
 * protocol its server does not.
 */
const WIRE_PATTERNS = [
    /^shared\//, // the sync protocol and the client link
    /^client-(?:web|desktop)\/shims\/(?:rpc-client|agent-rpc)\.ts$/, // client half of the RPC codec
    /^client-(?:web|desktop)\/shims\/database\.ts$/, // the client's database gate
    // Shipped in the server image for its settings handler (server/Dockerfile),
    // so a change to it needs the server redeployed.
    /^client-web\/shims\/settings-helpers\.ts$/,
    /^client-desktop\/device\//, // the device's log reader and outbox
    /^src-electron\/serverConnection\.js$/ // Electron half of the server connection
];

/**
 * Code the server provably never imports: the Vue app, its assets and styles,
 * the Electron shell, the .NET sidecar, and the client shims. Everything else
 * (stores, services, shared, api, coordinators, plugins, localization, root
 * manifests) is either imported by the server or too close to call, so it
 * counts as a server change. The wire modules above are client code too, but
 * are checked first: a client and its server must move to a new protocol
 * together, which only a MINOR guarantees.
 */
const CLIENT_ONLY_PATTERNS = [
    /^src\/components\//,
    /^src\/views\//,
    /^src\/styles\//,
    /^src\/assets\//,
    /^src\/types\//,
    /^src\/app\.(?:js|ts)$/,
    /^src\/App\.vue$/,
    /^src\/main\.(?:js|ts)$/,
    /^src\/[^/]+\.css$/,
    /^index\.html$/,
    /^src-electron\//,
    /^client-desktop\//,
    /^client-web\//,
    /^Dotnet\//,
    /^electron-builder\.config\.js$/,
    // The Home Assistant integration: HACS installs it from a release, and the
    // server never loads it.
    /^custom_components\//,
    /^hacs\.json$/
];

const LEVEL_RANK = { none: 0, client: 1, server: 2, major: 3 };

function strongest(
    a: 'none' | 'client' | 'server' | 'major',
    b: 'none' | 'client' | 'server' | 'major'
): 'none' | 'client' | 'server' | 'major' {
    return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

/**
 * @param file Repo-relative path with forward slashes
 */
export function classifyFile(file: string): 'major' | 'server' | 'client' | 'none' {
    if (file === 'vrcx') {
        return 'server';
    }
    if (IGNORED_PATTERNS.some((pattern) => pattern.test(file))) {
        return 'none';
    }
    if (WIRE_PATTERNS.some((pattern) => pattern.test(file))) {
        return 'server';
    }
    if (CLIENT_ONLY_PATTERNS.some((pattern) => pattern.test(file))) {
        return 'client';
    }
    return 'server';
}

/**
 * Maps a commit's changed files onto the paths they change in the app:
 * `overlay/<path>` is `<path>`, and a patch file is every upstream path its diff
 * touches (read at `commit`, or its parent for a deleted patch).
 *
 * @param [readRev] Reads `<rev>:<path>` (a seam for tests)
 */
export function expandPatchFiles(
    commit: string,
    files: string[],
    readRev: (rev: string) => string | null = readRevision
): string[] {
    const out = [];
    for (const file of files) {
        if (file.startsWith('overlay/')) {
            out.push(file.slice('overlay/'.length));
        } else if (/^patches\/.+\.patch$/.test(file)) {
            const text = readRev(`${commit}:${file}`) ?? readRev(`${commit}^:${file}`) ?? '';
            const touched = [...text.matchAll(/^diff --git a\/(\S+) b\/\S+$/gm)].map((match) => match[1]);
            out.push(...(touched.length ? touched : [file]));
        } else {
            out.push(file);
        }
    }
    return out;
}

function readRevision(rev: string): string | null {
    try {
        return execFileSync('git', ['show', rev], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore']
        });
    } catch {
        return null;
    }
}

/**
 * The strongest level a commit's files add up to.
 */
export function classifyFiles(files: string[]): 'major' | 'server' | 'client' | 'none' {
    let level: 'major' | 'server' | 'client' | 'none' = 'none';
    for (const file of files) {
        const fileLevel = classifyFile(file);
        if (fileLevel === 'major') {
            return 'major';
        }
        if (fileLevel === 'server') {
            level = 'server';
        } else if (fileLevel === 'client' && level === 'none') {
            level = 'client';
        }
    }
    return level;
}

function readRepoFile(file: string): string {
    return readFileSync(path.join(REPO_ROOT, file), 'utf8').trim();
}

function gitOutput(args: string[], cwd: string = REPO_ROOT) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function isAncestor(ancestor: string, descendant: string, cwd: string): boolean {
    try {
        execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore' });
        return true;
    } catch {
        return false;
    }
}

export function parseForkTag(tag: string): { major: number; minor: number; patch: number } {
    const match = FORK_TAG_RE.exec(tag ?? '');
    if (!match) {
        throw new Error(`Not a fork release tag: ${tag}`);
    }
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** @returns Fork tags, oldest first */
export function forkTags(): string[] {
    const tags = gitOutput(['tag', '--list', 'v*'])
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => FORK_TAG_RE.test(line));
    tags.sort((a, b) => {
        const left = parseForkTag(a);
        const right = parseForkTag(b);
        return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
    });
    return tags;
}

/**
 * The next version, given the last tag and what the range contains.
 */
export function nextVersion({
    last,
    vrcxVersion,
    level
}: {
    last: { major: number; minor: number; patch: number } | null;
    vrcxVersion: string;
    level: 'major' | 'server' | 'client' | 'none';
}): { version: string; bump: 'major' | 'server' | 'client' } | null {
    const major = vrcxVersion.replaceAll('.', '');
    if (!/^\d{8}$/.test(major)) {
        throw new Error(`Unrecognised VRCX version in Version: ${vrcxVersion}`);
    }
    // A new base restarts the counter, whether or not the range only contains
    // the Version bump itself.
    if (level === 'major' || !last || last.major !== Number(major)) {
        return { version: `${major}.1.0`, bump: 'major' };
    }
    if (level === 'server') {
        return { version: `${major}.${last.minor + 1}.0`, bump: 'server' };
    }
    if (level === 'client') {
        return { version: `${major}.${last.minor}.${last.patch + 1}`, bump: 'client' };
    }
    return null;
}

/**
 * Fetch upstream's `master` into a private ref, so the sync's upstream commits
 * can be excluded without depending on an `upstream` remote being configured.
 *
 * @returns The ref to exclude, or null when the fetch failed
 */
function fetchUpstreamRef(): string | null {
    try {
        gitOutput(['fetch', '--quiet', '--no-tags', UPSTREAM_URL, '+refs/heads/master:refs/vrcx/upstream-master']);
        return 'refs/vrcx/upstream-master';
    } catch (err) {
        process.stderr.write(`Could not fetch ${UPSTREAM_URL} (${err.message}); upstream commits may be listed.\n`);
        return null;
    }
}

/**
 * Resolve the GitHub API config, or null when the caller has no credentials
 * (local runs and tests). The token is never written to disk or logged.
 */
function githubConfig({ repo, token, prs = true }: { repo?: string; token?: string; prs?: boolean } = {}) {
    if (!prs) {
        return null;
    }
    const repository = repo ?? process.env.GITHUB_REPOSITORY ?? '';
    const credentials = token ?? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '';
    if (!repository || !credentials) {
        return null;
    }
    return { repo: repository, token: credentials };
}

export type PullRequestEntry = { number: number; title: string; url: string; login: string | null };

function pullEntry(pull: {
    number: number;
    title: string;
    html_url: string;
    user?: { login?: string } | null;
}): PullRequestEntry {
    return {
        number: pull.number,
        title: pull.title,
        url: pull.html_url,
        login: pull.user?.login ?? null
    };
}

/**
 * @param endpoint E.g. `commits/<hash>/pulls`
 */
async function githubGet(github: { repo: string; token: string }, endpoint: string): Promise<any> {
    const response = await fetch(`https://api.github.com/repos/${github.repo}/${endpoint}`, {
        headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${github.token}`,
            'user-agent': 'vrcx-headless-release-plan'
        }
    });
    if (!response.ok) {
        throw new Error(`GitHub API answered ${response.status}`);
    }
    return response.json();
}

/**
 * The pull request a commit was merged in, if GitHub knows one.
 *
 * `null` means GitHub knows of no PR for the commit (a direct push, or a PR
 * closed before its merge); `undefined` means the lookup itself failed, in
 * which case the caller should not spend a second lookup per commit.
 */
async function fetchPullRequest(
    github: { repo: string; token: string },
    hash: string
): Promise<PullRequestEntry | null | undefined> {
    try {
        const pulls = await githubGet(github, `commits/${hash}/pulls`);
        const pull = Array.isArray(pulls) ? (pulls.find((entry) => entry.merged_at) ?? pulls[0]) : null;
        return pull?.number ? pullEntry(pull) : null;
    } catch (err) {
        process.stderr.write(`GitHub lookup failed for ${hash} (${err.message}); using commit subjects.\n`);
        return undefined;
    }
}

/**
 * A pull request by number: unlike `commits/<hash>/pulls`, this also answers
 * for a PR that was closed without being merged.
 */
async function fetchPullRequestByNumber(
    github: { repo: string; token: string },
    number: number,
    cache?: Map<number, PullRequestEntry | null>
): Promise<PullRequestEntry | null> {
    if (cache?.has(number)) {
        return cache.get(number) ?? null;
    }
    let entry = null;
    try {
        entry = pullEntry(await githubGet(github, `pulls/${number}`));
    } catch (err) {
        process.stderr.write(`GitHub lookup failed for PR #${number} (${err.message}); using commit subjects.\n`);
    }
    cache?.set(number, entry);
    return entry;
}

/**
 * The PR number of the merge commit that brought `hash` into `to`'s
 * first-parent history, read from git's standard
 * `Merge pull request #N from ...` subject.
 *
 * This exists because GitHub only associates a commit with a PR that was
 * *merged*: a PR closed before the local merge reached the base branch has no
 * association, and the changelog then fell back to a bare hash (PR #29 in
 * v20261114.15.0). The merge commit that landed it still names the PR.
 */
export function mergePullRequestNumber(hash: string, to: string, cwd: string = REPO_ROOT): number | null {
    if (!isAncestor(hash, to, cwd)) {
        return null;
    }
    // Merge commits after `hash` on a path to `to`, oldest first. The first
    // that names a PR and that introduced `hash` into the first-parent line
    // is the merge that brought it in. Requiring that it was *not* already in
    // the first parent keeps a later merge from claiming a commit that had
    // simply been pushed to the branch before.
    const merges = gitOutput(['rev-list', '--ancestry-path', '--merges', '--reverse', `${hash}..${to}`], cwd)
        .split('\n')
        .filter(Boolean);
    for (const merge of merges) {
        const subject = gitOutput(['log', '-1', '--format=%s', merge], cwd).trim();
        const match = /^Merge pull request #(\d+)\b/.exec(subject);
        if (!match) {
            continue;
        }
        const parents = gitOutput(['log', '-1', '--format=%P', merge], cwd).trim().split(' ');
        if (parents.length >= 2 && isAncestor(hash, parents[1], cwd) && !isAncestor(hash, parents[0], cwd)) {
            return Number(match[1]);
        }
    }
    return null;
}

/**
 * One changelog entry per merged PR (all commits of a PR collapse into its
 * title and author), or one per commit when there is no PR to point at.
 */
export function groupUnits(
    changes: {
        hash: string;
        subject: string;
        level: 'major' | 'server' | 'client' | 'none';
        pr: { number: number; title: string; url: string; login: string | null } | null;
    }[]
) {
    const byNumber: Map<number, Record<string, any>> = new Map();
    const units: Record<string, any>[] = [];
    for (const change of changes) {
        if (change.pr) {
            const existing = byNumber.get(change.pr.number);
            if (existing) {
                existing.level = strongest(existing.level, change.level);
                existing.hashes.push(change.hash);
                continue;
            }
            const unit = { ...change.pr, level: change.level, hashes: [change.hash] };
            byNumber.set(change.pr.number, unit);
            units.push(unit);
            continue;
        }
        units.push({ title: change.subject, hash: change.hash, level: change.level, hashes: [change.hash] });
    }
    return units;
}

export function formatEntry(unit: {
    title: string;
    number?: number;
    url?: string;
    login?: string | null;
    hash?: string;
}): string {
    if (unit.number) {
        const author = unit.login ? ` by [@${unit.login}](https://github.com/${unit.login})` : '';
        return `- ${unit.title} ([#${unit.number}](${unit.url}))${author}`;
    }
    if (unit.hash) {
        return `- ${unit.title} (${String(unit.hash).slice(0, 7)})`;
    }
    return `- ${unit.title}`;
}

function entries(units: Record<string, any>[], level: 'server' | 'client') {
    return units.filter((unit) => unit.level === level).map(formatEntry);
}

export function formatSection({
    version,
    date,
    newBase,
    units
}: {
    version: string;
    date: string;
    newBase: string | null;
    units: Record<string, any>[];
}): string {
    const lines = [`## v${version} (${date})`, ''];
    const server = entries(units, 'server');
    const client = entries(units, 'client');

    if (newBase) {
        lines.push(`Based on VRCX ${newBase}.`, '');
    }

    if (server.length > 0) {
        lines.push('The server container must be redeployed for this release.', '');
        lines.push('### Requires a server redeploy', '', ...server, '');
    } else {
        lines.push('No server changes: this release is client-only and needs no redeploy.', '');
    }

    if (client.length > 0) {
        lines.push('### Client-only changes', '', ...client, '');
    }

    if (server.length === 0 && client.length === 0) {
        lines.push('### Changes', '', '- Release bookkeeping only.', '');
    }

    return lines.join('\n');
}

function countCommits(range: string, excludeRef: string | null): number {
    const args = ['rev-list', '--count', '--no-merges', range];
    if (excludeRef) {
        args.push('--not', excludeRef);
    }
    return Number(gitOutput(args).trim());
}

export async function planRelease({
    from,
    to = 'HEAD',
    date,
    repo,
    token,
    prs = true,
    excludeUpstream = false
}: {
    from?: string;
    to?: string;
    date?: string;
    repo?: string;
    token?: string;
    prs?: boolean;
    excludeUpstream?: boolean;
} = {}) {
    const tags = forkTags();
    const lastTag = from ?? tags.at(-1) ?? null;
    if (!lastTag) {
        throw new Error('No fork release tag (v<date>.<minor>.<patch>) found; pass --from.');
    }
    const last = parseForkTag(lastTag);
    const vrcxVersion = readRepoFile('vrcx/Version');
    const major = Number(vrcxVersion.replaceAll('.', ''));
    const newBase = last.major !== major;

    // After an upstream sync the range would otherwise contain thousands of
    // upstream commits, which are not fork changes and have no place in this
    // changelog. Start at the commit that brought the new base in instead.
    let rangeFrom = lastTag;
    let syncCommit = null;
    if (newBase) {
        // `vrcx` is the submodule pin; `Version` was upstream's file at the
        // root before the submodule.
        syncCommit = gitOutput(['log', '-1', '--format=%H', `${lastTag}..${to}`, '--', 'vrcx', 'Version']).trim();
        if (syncCommit) {
            rangeFrom = syncCommit;
        }
    }

    const github = githubConfig({ repo, token, prs });
    const upstreamRef = excludeUpstream ? fetchUpstreamRef() : null;

    const log = gitOutput([
        'log',
        '--no-merges',
        '--reverse',
        '--format=%H%x1f%s',
        `${rangeFrom}..${to}`,
        // Upstream's own commits are not fork changes; without this, a sync to
        // master HEAD (no new Version, so no new-base reset) would flood the
        // fork changelog with VRCX's commits.
        ...(upstreamRef ? ['--not', upstreamRef] : [])
    ]);

    const changes: {
        hash: string;
        subject: string;
        level: 'major' | 'server' | 'client' | 'none';
        pr: PullRequestEntry | null;
    }[] = [];
    const pullCache: Map<number, PullRequestEntry | null> = new Map();
    for (const line of log.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) {
            continue;
        }
        const separator = trimmed.indexOf('\x1f');
        const hash = trimmed.slice(0, separator);
        const subject = trimmed.slice(separator + 1);
        const files = gitOutput(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', hash])
            .split('\0')
            .filter(Boolean);
        const level = classifyFiles(expandPatchFiles(hash, files));
        if (level === 'none') {
            continue;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- one GitHub request at a time, within its rate limit
        let pr = github ? await fetchPullRequest(github, hash) : null;
        if (github && pr === null) {
            // GitHub has no merged PR for this commit. A PR closed before its
            // merge still has one named by the merge commit that landed it.
            const number = mergePullRequestNumber(hash, to);
            if (number !== null) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- one GitHub request at a time, within its rate limit
                pr = await fetchPullRequestByNumber(github, number, pullCache);
            }
        }
        changes.push({ hash, subject, level, pr: pr ?? null });
    }

    const units = groupUnits(changes);

    // A sync to master HEAD has no fork commit of its own, so say so: the
    // release does carry upstream's (server) changes even though they are not
    // in the fork changelog.
    const upstreamCommits =
        excludeUpstream && upstreamRef
            ? countCommits(`${rangeFrom}..${to}`, null) - countCommits(`${rangeFrom}..${to}`, upstreamRef)
            : 0;
    if (upstreamCommits > 0) {
        units.unshift({
            title: `Sync upstream master (${upstreamCommits} upstream commit${upstreamCommits === 1 ? '' : 's'})`,
            level: 'server',
            hashes: []
        });
    }

    const level = units.reduce<'major' | 'server' | 'client' | 'none'>(
        (current, unit) => strongest(current, unit.level),
        'none'
    );
    const next = nextVersion({ last, vrcxVersion, level });
    if (!next) {
        return { hasChanges: false, lastTag, last, vrcxVersion, upstreamCommits, changes: [], units: [] };
    }

    const section = formatSection({
        version: next.version,
        date: date ?? new Date().toISOString().slice(0, 10),
        newBase: newBase ? vrcxVersion : null,
        units
    });

    return {
        hasChanges: true,
        lastTag,
        last,
        vrcxVersion,
        tag: `v${next.version}`,
        version: next.version,
        bump: next.bump,
        newBase: newBase ? vrcxVersion : null,
        upstreamCommits,
        server: units.filter((unit) => unit.level === 'server'),
        client: units.filter((unit) => unit.level === 'client'),
        units,
        section
    };
}

const CHANGELOG_HEADER =
    '# Changelog\n\nFork-only changes, newest first. Upstream VRCX changes are not listed here.\n\n';

export function writeRelease(plan: Awaited<ReturnType<typeof planRelease>>) {
    if (!plan.hasChanges) {
        throw new Error('Nothing to release.');
    }
    const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
    const existing = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf8') : CHANGELOG_HEADER;
    const firstSection = existing.search(/^## /m);
    const header = firstSection === -1 ? existing.replace(/\s*$/, '\n\n') : existing.slice(0, firstSection);
    const rest = firstSection === -1 ? '' : existing.slice(firstSection);
    writeFileSync(changelogPath, `${header}${plan.section}\n${rest}`);
    writeFileSync(path.join(REPO_ROOT, 'server/VERSION'), `${plan.version.split('.').slice(1).join('.')}\n`);
}

/**
 * @param tag `vX.Y.Z` or `X.Y.Z`
 * @returns The changelog section for that release, or '' when missing
 */
export function extractNotes(tag: string): string {
    const changelogPath = path.join(REPO_ROOT, 'CHANGELOG.md');
    if (!existsSync(changelogPath)) {
        return '';
    }
    const text = readFileSync(changelogPath, 'utf8');
    const version = String(tag).replace(/^v/, '');
    const heading = new RegExp(`^## v${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b.*$`, 'm');
    const match = heading.exec(text);
    if (!match) {
        return '';
    }
    const start = match.index;
    const after = text.slice(start + match[0].length);
    const nextSection = after.search(/^## /m);
    const end = nextSection === -1 ? text.length : start + match[0].length + nextSection;
    return `${text.slice(start, end).trim()}\n`;
}

function parseArgs(argv: string[]) {
    const flags: Record<string, string | boolean> = {};
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (!arg.startsWith('--')) {
            throw new Error(`Unexpected argument: ${arg}`);
        }
        const name = arg.slice(2);
        if (
            name === 'json' ||
            name === 'write' ||
            name === 'help' ||
            name === 'no-prs' ||
            name === 'exclude-upstream'
        ) {
            flags[name] = true;
        } else if (name === 'notes' || name === 'from' || name === 'to' || name === 'date' || name === 'repo') {
            const value = argv[index + 1];
            if (!value || value.startsWith('--')) {
                throw new Error(`--${name} needs a value`);
            }
            flags[name] = value;
            index += 1;
        } else {
            throw new Error(`Unknown option: --${name}`);
        }
    }
    return flags;
}

const USAGE = `Usage: node server/scripts/release-plan.ts [--json | --write] [--notes <tag>] [--from <tag>] [--to <ref>] [--date <YYYY-MM-DD>] [--repo <owner/name>] [--no-prs] [--exclude-upstream]

  --json              print { hasChanges, tag, version, bump, ... } instead of the section
  --write             plan, then update CHANGELOG.md and server/VERSION
  --notes             print the changelog section of an already released tag
  --no-prs            list commits instead of looking up their pull requests
  --exclude-upstream  leave out commits reachable from upstream's master (a sync
                      to master HEAD has no other marker)
`;

export async function main(argv = process.argv.slice(2)) {
    const flags = parseArgs(argv);
    if (flags.help) {
        process.stdout.write(USAGE);
        return 0;
    }
    if (typeof flags.notes === 'string') {
        process.stdout.write(extractNotes(flags.notes));
        return 0;
    }

    const plan = await planRelease({
        from: typeof flags.from === 'string' ? flags.from : undefined,
        to: typeof flags.to === 'string' ? flags.to : undefined,
        date: typeof flags.date === 'string' ? flags.date : undefined,
        repo: typeof flags.repo === 'string' ? flags.repo : undefined,
        prs: flags['no-prs'] !== true,
        excludeUpstream: flags['exclude-upstream'] === true
    });

    if (flags.json) {
        const { section, units, ...rest } = plan;
        process.stdout.write(`${JSON.stringify({ ...rest, count: units.length, section }, null, 2)}\n`);
        return 0;
    }

    if (!plan.hasChanges) {
        process.stdout.write(`Nothing to release since ${plan.lastTag}.\n`);
        return 0;
    }

    if (flags.write) {
        writeRelease(plan);
    }
    process.stdout.write(`${plan.section}\n`);
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = await main();
    } catch (err) {
        process.stderr.write(`${err.message}\n`);
        process.exitCode = 1;
    }
}
