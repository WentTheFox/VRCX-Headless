/**
 * Node ESM resolve hook.
 *
 * Two jobs, both in service of the "never edit `src/**`" invariant:
 *
 * 1. Emulate Vite's resolver, so VRCX's extensionless / directory imports (`from '../database'`) work under plain Node.
 * 2. Apply an alias map, swapping browser-only modules for headless stubs at resolution time.
 *
 * The alias set comes from the registration data (`initialize`): the server
 * registers ./aliases.ts (register-hooks.mts), and the test harness's
 * headless client registers its own (server/test/harness/client-aliases.ts).
 * Registered without data, the hook uses ./aliases.ts.
 *
 * It also forces `format: 'module'` for everything under `vrcx-patched/src/` and
 * `shared/`, because neither has a package.json with `"type": "module"` and
 * Node would otherwise parse those ESM files as CommonJS.
 */
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as serverAliases from './aliases.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** Folders of ESM files with no `"type": "module"` package.json above them. */
const forcedEsmRoots = [path.join(repoRoot, 'vrcx-patched', 'src'), path.join(repoRoot, 'shared')];

type AliasSet = {
    aliases: Record<string, string>;
    packageAliases: Record<string, string>;
    resolveExtensions: readonly string[];
    resolveIndexFiles: readonly string[];
};

/** Alias map with absolute, normalised keys. */
let aliasMap: Map<string, string>;

/** Bare npm specifier -> absolute shim path. */
let packageAliasMap: Map<string, string>;

let resolveExtensions: readonly string[];
let resolveIndexFiles: readonly string[];

function buildMaps(set: AliasSet) {
    aliasMap = new Map(
        Object.entries(set.aliases).map(([from, to]) => [path.join(repoRoot, from), path.join(repoRoot, to)])
    );
    packageAliasMap = new Map(Object.entries(set.packageAliases).map(([from, to]) => [from, path.join(repoRoot, to)]));
    ({ resolveExtensions, resolveIndexFiles } = set);
}

buildMaps(serverAliases);

/**
 * Node's hook for the data passed to `register()`.
 *
 * @param [data] `aliasModule` is the file URL of a module exporting `aliases`, `packageAliases`,
 *   `resolveExtensions` and `resolveIndexFiles`, which replace the server's
 */
export async function initialize(data?: { aliasModule?: string }) {
    if (data?.aliasModule) {
        buildMaps(await import(data.aliasModule));
    }
}

/**
 * Resolve a path the way Vite would: exact file, then with extensions, then as
 * a directory index.
 *
 * @param basePath Absolute, extension-less or exact path
 * @returns Absolute path to an existing file
 */
function resolveLikeVite(basePath: string): string | null {
    for (const ext of resolveExtensions) {
        const candidate = basePath + ext;
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return candidate;
        }
    }
    if (existsSync(basePath) && statSync(basePath).isDirectory()) {
        for (const indexFile of resolveIndexFiles) {
            const candidate = path.join(basePath, indexFile);
            if (existsSync(candidate) && statSync(candidate).isFile()) {
                return candidate;
            }
        }
    }
    return null;
}

export async function resolve(specifier: string, context: { parentURL?: string }, nextResolve: Function) {
    const packageAlias = packageAliasMap.get(specifier);
    if (packageAlias) {
        return {
            url: pathToFileURL(packageAlias).href,
            shortCircuit: true
        };
    }

    if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
        const parentPath = context.parentURL?.startsWith('file:')
            ? fileURLToPath(context.parentURL)
            : path.join(process.cwd(), 'index.js');

        // Strip Vite-only suffixes (`?worker&inline`, `?url`, `?raw`, …) before
        // touching the filesystem or the alias map — `path.resolve` treats `?`
        // as a literal filename character, not a query separator, so a candidate
        // path built from the raw specifier never matches a real file and
        // silently falls through to `nextResolve` below: no alias, and no
        // `format: 'module'` forcing either. A path- or package-aliased target
        // is what's actually meant to load, regardless of the suffix Vite would
        // have consumed at build time.
        const specifierPath = specifier.split(/[?#]/)[0];
        const requested = path.resolve(path.dirname(parentPath), specifierPath);
        const resolved = resolveLikeVite(requested);

        if (resolved) {
            // A replacement may import the module it replaces, to choose
            // between the two at run time (client-desktop's dispatchers).
            const aliased = aliasMap.get(resolved);
            const target = aliased && aliased !== parentPath ? aliased : resolved;
            return {
                url: pathToFileURL(target).href,
                // ESM by convention, under a package.json with no "type"
                // field, so Node needs to be told explicitly.
                format: forcedEsmRoots.some((root) => target.startsWith(root))
                    ? target.endsWith('.ts')
                        ? 'module-typescript'
                        : 'module'
                    : undefined,
                shortCircuit: true
            };
        }
    }

    return nextResolve(specifier, context);
}
