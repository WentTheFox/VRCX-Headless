#!/usr/bin/env node
/**
 * Guards against dependency drift between server/package.json and upstream's
 * vrcx/package.json (with the fork's patches applied).
 *
 * The server declares its own runtime dependencies so the Docker image can be
 * built from a small manifest instead of installing upstream's ~100 dev
 * dependencies (electron, vite, the whole Vue toolchain) under QEMU. The cost
 * of that is two places to state a version — and if they drift, the container
 * silently runs a different Vue/Pinia than the client is built against.
 *
 * Run by CI. Exits non-zero with an explanation on any mismatch. The
 * comparison is exported for server/test/check-deps.test.js.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @param {string} relativePath
 * @returns {any}
 */
function readManifest(relativePath) {
    return JSON.parse(readFileSync(path.join(repoRoot, relativePath), 'utf8'));
}

/**
 * @param {{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> }} vrcxManifest
 * @param {{ dependencies?: Record<string, string> }} serverManifest
 * @returns {{ problems: string[]; serverOnly: string[]; count: number }}
 */
export function compareDependencies(vrcxManifest, serverManifest) {
    const vrcxDeps = { ...vrcxManifest.dependencies, ...vrcxManifest.devDependencies };
    const serverDeps = serverManifest.dependencies ?? {};
    const problems = [];
    const serverOnly = [];
    for (const [name, range] of Object.entries(serverDeps)) {
        const vrcxRange = vrcxDeps[name];
        if (vrcxRange === undefined) {
            serverOnly.push(`${name}@${range}`);
        } else if (vrcxRange !== range) {
            problems.push(`  ${name}: server declares ${range}, vrcx/package.json declares ${vrcxRange}`);
        }
    }
    return { problems, serverOnly, count: Object.keys(serverDeps).length };
}

/**
 * Compares this checkout's manifests and reports the result.
 *
 * @param {{ log?: (line: string) => void; error?: (line: string) => void; read?: (path: string) => any }} [options]
 *   `read` loads a manifest by repo-relative path (a seam for tests).
 * @returns {number} The exit code
 */
export function main({ log = console.log, error = console.error, read = readManifest } = {}) {
    const { problems, serverOnly, count } = compareDependencies(read('vrcx/package.json'), read('server/package.json'));
    if (serverOnly.length > 0) {
        log(`Server-only dependencies (not used by the client build): ${serverOnly.join(', ')}`);
    }
    if (problems.length > 0) {
        error(
            'Dependency drift between server/package.json and vrcx/package.json:\n' +
                problems.join('\n') +
                '\n\nThe server and the client must run the same versions. Update whichever ' +
                'is stale, or the published container will not match the app it serves.'
        );
        return 1;
    }
    log(`server/package.json: ${count} dependencies, all consistent with vrcx/package.json.`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main();
}
