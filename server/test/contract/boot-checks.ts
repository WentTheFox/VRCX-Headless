/**
 * The checks the boot test applies to a recorded `serve` boot, as pure
 * functions over its log and module record, so each can be tested on a
 * fixture. Each returns the problems it found, and throws when its input
 * is empty: a check over nothing would pass whatever the server did.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { packageOf, isBareSpecifier, type ModuleRecord } from '../harness/one-copy.ts';
import { expectFound } from './scan.ts';

export type RunningServer = {
    child: { exitCode: number | null; signalCode: NodeJS.Signals | null };
    exited: Promise<number | null>;
    logs: () => string;
    stop: () => Promise<number | null>;
};

/**
 * Waits `ms` after "Serving on", then stops the server. Throws if it exited
 * on its own during the wait: a timer that throws after boot kills it with a
 * stack the log checks need not recognise, and stopping a dead server
 * reports nothing.
 */
export async function settleThenStop(server: RunningServer, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const settled = new Promise<'settled'>((resolve) => {
        timer = setTimeout(() => resolve('settled'), ms);
    });
    const outcome = await Promise.race([settled, server.exited.then((code) => ({ code }))]);
    clearTimeout(timer);
    if (outcome !== 'settled' || server.child.exitCode !== null || server.child.signalCode !== null) {
        const code = outcome === 'settled' ? (server.child.exitCode ?? server.child.signalCode) : outcome.code;
        throw new Error(`serve exited (${code}) within ${ms} ms of "Serving on"\n${server.logs()}`);
    }
    await server.stop();
}

/** Log lines that mean a module failed to load, or a promise failed with no one listening. */
const BOOT_FAILURES: { what: string; pattern: RegExp }[] = [
    { what: 'a missing module', pattern: /ERR_MODULE_NOT_FOUND|Cannot find (module|package)/ },
    { what: 'a missing export', pattern: /does not provide an export named/ },
    { what: 'an unhandled rejection', pattern: /Unhandled rejection/ },
    { what: 'an uncaught exception', pattern: /Uncaught exception|uncaughtException/i }
];

/**
 * The one request a boot may make off loopback: upstream's `vrcStatus` store
 * fetches status.vrchat.com without a catch. The harness refuses it, and the
 * server logs the refusal as an unhandled rejection; with a network it
 * succeeds.
 */
const ALLOWED_OFF_LOOPBACK = /\bstatus\.vrchat\.com\b/;

/** The log line of a fetch the harness refused for leaving loopback. */
const REFUSED_OFF_LOOPBACK = /Unhandled rejection .*fetch failed .*(Proxy response \(403\)|ECONNREFUSED [\d.]+:9\b)/;

/**
 * Lines of a boot's output that show a module failing to load, or an
 * unhandled rejection or exception, and any request off loopback but the
 * status check.
 *
 * @param offLoopback The requests the harness refused for leaving loopback (`fake.offLoopback`). Up to as many
 *   unhandled rejections from a refused fetch as there were requests to status.vrchat.com are the harness's doing
 */
export function bootLogProblems(logs: string, offLoopback: readonly string[]): string[] {
    const lines = expectFound(
        logs.split('\n').filter((line) => line.trim() !== ''),
        'lines in the boot log'
    );
    if (!lines.some((line) => line.includes('Serving on '))) {
        return ['The boot log has no "Serving on" line'];
    }
    const problems: string[] = offLoopback
        .filter((request) => !ALLOWED_OFF_LOOPBACK.test(request))
        .map((request) => `a request off loopback: ${request}`);
    const refusedOffLoopback = offLoopback.length - problems.length;
    let refused = 0;
    for (const line of lines) {
        if (REFUSED_OFF_LOOPBACK.test(line) && refused < refusedOffLoopback) {
            refused++;
            continue;
        }
        const failure = BOOT_FAILURES.find(({ pattern }) => pattern.test(line));
        if (failure) {
            problems.push(`${failure.what}: ${line.trim()}`);
        }
    }
    return problems;
}

/** The one module under `views/` the store graph needs: a pure function (AGENTS.md, "The store graph"). */
const ALLOWED_VIEW_MODULES = new Set(['views/GameLog/sessions/buildGameLogSessions.js']);

/**
 * Loaded modules under upstream's `components/` or `views/`. Loading one
 * means a store reached the view tree, which pulls in hundreds of `.vue`
 * files the server cannot run; the aliases in `server/aliases.ts` exist to
 * cut those edges.
 *
 * @param upstreamSrc `vrcx-patched/src` as an absolute path
 */
export function viewModuleProblems(records: ModuleRecord[], upstreamSrc: string): string[] {
    const upstream = expectFound(
        records.flatMap(({ url }) => {
            if (!url.startsWith('file:')) {
                return [];
            }
            const relative = path.relative(upstreamSrc, fileURLToPath(url)).split(path.sep).join('/');
            return relative.startsWith('..') || path.isAbsolute(relative) ? [] : [relative];
        }),
        'loaded modules under vrcx-patched/src'
    );
    const problems = new Set<string>();
    for (const relative of upstream) {
        if (/^(components|views)\//.test(relative) && !ALLOWED_VIEW_MODULES.has(relative)) {
            problems.add(`loaded vrcx-patched/src/${relative}`);
        }
    }
    return [...problems].toSorted();
}

/**
 * The repository files `serve` loaded that the server image's runtime stage does not copy.
 * A unit test or a local boot finds every file in the checkout, so a server module that
 * imports from a directory the image leaves out passes both and fails only when the image
 * starts. The paths the runtime stage copies from the build context are read from the
 * Dockerfile; `node_modules` comes from another stage and is not checked here.
 *
 * It covers the modules the boot loaded on the main thread before the boot test stopped
 * the server: not a module first imported later, nor one only the database writer worker
 * loads, and it reads neither `.dockerignore` nor where each `COPY` puts its files.
 */
export function imageCopyProblems(records: ModuleRecord[], repoRoot: string, dockerfile: string): string[] {
    const stage = dockerfile.split(/^FROM\s/m).find((part) => /\sAS\s+runtime\s*$/im.test(part.split('\n')[0]));
    if (!stage) {
        return ['no runtime stage in the Dockerfile'];
    }
    const copied = stage
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('COPY ') && !line.includes('--from='))
        .map((line) => line.split(/\s+/)[1].replace(/\/$/, ''));
    if (copied.length === 0) {
        return ['no COPY from the build context in the runtime stage'];
    }
    const loaded = expectFound(
        records.flatMap(({ url }) => {
            if (!url.startsWith('file:')) {
                return [];
            }
            const relative = path.relative(repoRoot, fileURLToPath(url)).split(path.sep).join('/');
            if (
                relative.startsWith('..') ||
                path.isAbsolute(relative) ||
                relative.split('/').includes('node_modules')
            ) {
                return [];
            }
            return [relative];
        }),
        'loaded modules in the repository'
    );
    const problems = new Set<string>();
    for (const relative of loaded) {
        // The test preloads its module recorder; the image never loads it.
        if (relative.startsWith('server/test/')) {
            continue;
        }
        if (!copied.some((source) => relative === source || relative.startsWith(`${source}/`))) {
            problems.add(`the image does not copy ${relative}`);
        }
    }
    return [...problems].toSorted();
}

export type LockfileImporter = { dependencies?: Record<string, { specifier: string; version: string }> };

/** A lockfile version without its peer suffix: `3.5.46(typescript@6.0.3)` is `3.5.46`. */
export function lockedVersion(version: string): string {
    const at = version.indexOf('(');
    return at === -1 ? version : version.slice(0, at);
}

function installedVersion(dir: string): string | undefined {
    try {
        return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
    } catch {
        return undefined;
    }
}

/**
 * Bare imports from the server's or upstream's own code (outside
 * `node_modules`) that resolved to a package `server/package.json` does not
 * declare, or to a version other than the one the lockfile pins for the
 * server. The image installs only what the server declares, at the
 * lockfile's versions, so either would differ between a developer's boot
 * and the image's.
 *
 * @param [readVersion] Reads a package directory's version (a seam for tests)
 */
export function dependencyProblems(
    records: ModuleRecord[],
    serverManifest: { dependencies?: Record<string, string> },
    serverImporter: LockfileImporter,
    readVersion: (dir: string) => string | undefined = installedVersion
): string[] {
    const imported = new Map<string, { dir: string; from: string }>();
    for (const { specifier, parentURL, url } of records) {
        if (!parentURL?.startsWith('file:') || !url.startsWith('file:') || !isBareSpecifier(specifier)) {
            continue;
        }
        const parentFile = fileURLToPath(parentURL);
        const pkg = packageOf(fileURLToPath(url));
        // From inside node_modules, or an alias to a shim: not the server's to declare.
        if (packageOf(parentFile) || !pkg) {
            continue;
        }
        imported.set(pkg.name, { dir: pkg.dir, from: parentFile });
    }
    expectFound([...imported.keys()], 'bare imports of packages from the server or upstream');

    const declared = serverManifest.dependencies ?? {};
    const locked = serverImporter.dependencies ?? {};
    const problems: string[] = [];
    for (const [name, { dir, from }] of [...imported].toSorted(([a], [b]) => a.localeCompare(b))) {
        if (!(name in declared)) {
            problems.push(`${name} is imported by ${from} but not declared in server/package.json`);
            continue;
        }
        const pinned = locked[name] ? lockedVersion(locked[name].version) : undefined;
        const installed = readVersion(dir);
        if (pinned === undefined) {
            problems.push(`${name} has no entry for the server in pnpm-lock.yaml`);
        } else if (installed !== pinned) {
            problems.push(`${name} ${installed ?? '(unreadable)'} is installed; pnpm-lock.yaml pins ${pinned}`);
        }
    }
    return problems;
}
