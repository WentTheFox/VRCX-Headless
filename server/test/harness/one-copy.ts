/**
 * Reads what `module-recorder.mts` wrote and finds packages loaded from more
 * than one directory. Two copies of `vue` or `pinia` give the server two
 * reactivity systems or two store registries, which fail quietly: a store
 * set up through one copy is invisible to code holding the other.
 *
 * Two rules:
 *
 * - A package that the server's or upstream's own code imports, and each of {@link SHARED_PACKAGES}, is loaded from one
 *   directory.
 * - No package is loaded twice at the same version. That is a peer-dependency split, two instances of identical code. A
 *   dependency's own dependency at two versions (`@vue/devtools-api` 6 for `vue-i18n`, 8 for `pinia`) is allowed: no
 *   module outside that dependency holds its state.
 *
 * Also a command, run inside the server image after a recorded boot:
 * `node server/test/harness/one-copy.ts <record file>` exits non-zero when
 * the first rule fails ({@link main}). It imports only Node built-ins, so it runs without the
 * server's hooks.
 */
import { readFileSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type ModuleRecord = { specifier: string; parentURL: string | null; url: string };

/** The preload that writes the record; pass it in `startServer`'s `preloads`, with `VRCX_MODULE_RECORD` set. */
export const MODULE_RECORDER = './server/test/harness/module-recorder.mts';

/** The packages the server and upstream's stores must share. */
export const SHARED_PACKAGES = [
    'vue',
    'pinia',
    '@vue/reactivity',
    '@vue/runtime-core',
    '@vue/runtime-dom',
    'vue-router',
    'vue-i18n',
    '@tanstack/vue-query'
];

/** Reads a record file: one JSON object per line. */
export function readRecords(file: string): ModuleRecord[] {
    return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as ModuleRecord);
}

/**
 * The package a file belongs to: the last `node_modules/<name>` (or
 * `node_modules/@scope/<name>`) in its path.
 *
 * @returns Null for a file outside `node_modules`
 */
export function packageOf(file: string): { name: string; dir: string } | null {
    const parts = file.split(/[\\/]/);
    const at = parts.lastIndexOf('node_modules');
    if (at === -1 || at + 1 >= parts.length) {
        return null;
    }
    const end = at + (parts[at + 1].startsWith('@') ? 3 : 2);
    if (end > parts.length) {
        return null;
    }
    return { name: parts.slice(at + 1, end).join('/'), dir: parts.slice(0, end).join(path.sep) };
}

function filePackage(url: string | null): { name: string; dir: string } | null {
    return url?.startsWith('file:') ? packageOf(fileURLToPath(url)) : null;
}

function realpathOr(dir: string): string {
    try {
        return realpathSync(dir);
    } catch {
        return dir;
    }
}

/**
 * Each recorded package, with the directories it was loaded from. Paths are
 * followed through symlinks, so pnpm's links to one store directory count
 * once.
 */
export function packageCopies(records: ModuleRecord[]): Map<string, Set<string>> {
    const copies = new Map<string, Set<string>>();
    for (const { url } of records) {
        const pkg = filePackage(url);
        if (!pkg) {
            continue;
        }
        const dirs = copies.get(pkg.name) ?? new Set<string>();
        dirs.add(realpathOr(pkg.dir));
        copies.set(pkg.name, dirs);
    }
    return copies;
}

/** A bare specifier: not relative, absolute, a URL or a Node built-in. */
export function isBareSpecifier(specifier: string): boolean {
    return !/^(\.{1,2}\/|\/|[a-z][a-z\d+.-]*:)/i.test(specifier) && !isBuiltin(specifier);
}

/**
 * The packages imported by bare specifier from code outside `node_modules`
 * (the server's and upstream's), counting only imports that resolved into
 * `node_modules`; an alias to a shim is not a package.
 */
export function directPackages(records: ModuleRecord[]): string[] {
    const names = new Set<string>();
    for (const { specifier, parentURL, url } of records) {
        if (parentURL?.startsWith('file:') && !filePackage(parentURL) && isBareSpecifier(specifier)) {
            const pkg = filePackage(url);
            if (pkg) {
                names.add(pkg.name);
            }
        }
    }
    return [...names].toSorted();
}

function versionOf(dir: string): string {
    try {
        return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? '?';
    } catch {
        return '?';
    }
}

function assertRecorded(records: ModuleRecord[]): void {
    if (records.length === 0) {
        throw new Error('The module record is empty: nothing was recorded, so nothing can be checked');
    }
}

/**
 * Throws unless each of `names` was loaded from exactly one directory.
 *
 * @returns Each package's one directory
 */
export function assertOneCopy(records: ModuleRecord[], names: readonly string[]): Map<string, string> {
    assertRecorded(records);
    if (names.length === 0) {
        throw new Error('No package names to check');
    }
    const copies = packageCopies(records);
    const problems: string[] = [];
    const found = new Map<string, string>();
    for (const name of names) {
        const dirs = [...(copies.get(name) ?? [])];
        if (dirs.length === 0) {
            problems.push(`${name}: never loaded`);
        } else if (dirs.length > 1) {
            problems.push(`${name}: ${dirs.length} copies\n    ${dirs.join('\n    ')}`);
        } else {
            found.set(name, dirs[0]);
        }
    }
    if (problems.length > 0) {
        throw new Error(`Not one copy of each package:\n  ${problems.join('\n  ')}`);
    }
    return found;
}

/**
 * Packages loaded from two directories holding the same version, one line
 * each.
 *
 * @param [readVersion] Reads a package directory's version (a seam for tests)
 */
export function findSplitCopies(records: ModuleRecord[], readVersion = versionOf): string[] {
    assertRecorded(records);
    const copies = packageCopies(records);
    if (copies.size === 0) {
        throw new Error('The module record names no package under node_modules');
    }
    const problems: string[] = [];
    for (const [name, dirs] of copies) {
        const byVersion = new Map<string, string[]>();
        for (const dir of dirs) {
            const version = readVersion(dir);
            byVersion.set(version, [...(byVersion.get(version) ?? []), dir]);
        }
        for (const [version, sameVersion] of byVersion) {
            if (sameVersion.length > 1) {
                problems.push(`${name}@${version}: ${sameVersion.length} copies\n    ${sameVersion.join('\n    ')}`);
            }
        }
    }
    return problems;
}

/**
 * Throws if any package was loaded from two directories holding the same
 * version.
 *
 * @returns How many packages were checked
 */
export function assertNoSplitCopies(records: ModuleRecord[], readVersion = versionOf): number {
    const problems = findSplitCopies(records, readVersion);
    if (problems.length > 0) {
        throw new Error(`Packages loaded twice at one version:\n  ${problems.join('\n  ')}`);
    }
    return packageCopies(records).size;
}

/**
 * Checks a record file: the first rule fails it, the second is reported. A
 * hoisted install (the image's) nests a dependency's dependency under each
 * package that needs a version other than the hoisted one, so two
 * dependencies can each get their own copy of one version; the developer
 * install's store does not, and the boot test holds it to both rules.
 *
 * @returns The exit code
 */
export function main(argv: string[], log = console.log, error = console.error): number {
    const file = argv[0];
    if (!file) {
        error('Usage: node server/test/harness/one-copy.ts <module record file>');
        return 2;
    }
    try {
        const records = readRecords(file);
        const names = [...new Set([...SHARED_PACKAGES, ...directPackages(records)])];
        const found = assertOneCopy(records, names);
        for (const [name, dir] of found) {
            log(`${name}@${versionOf(dir)}: one copy, ${dir}`);
        }
        const split = findSplitCopies(records);
        for (const line of split) {
            log(`note: a dependency's own dependency, loaded twice at one version: ${line}`);
        }
        log(`${packageCopies(records).size} packages loaded (${records.length} resolutions recorded).`);
        return 0;
    } catch (err) {
        error((err as Error).message);
        return 1;
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    process.exitCode = main(process.argv.slice(2));
}
