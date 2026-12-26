/**
 * Runs the fork's own tests in upstream's suite (`overlay/**\/*.test.js`) with
 * the tests within each file shuffled too. The suite as a whole only shuffles
 * the order of files: upstream's tests are not all independent of each other,
 * and patching them would add to every sync.
 */
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const files = globSync('**/*.test.js', { cwd: join(root, 'overlay') }).map((file) => file.replaceAll('\\', '/'));
const run = spawnSync(
    process.execPath,
    [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--sequence.shuffle', ...files],
    { cwd: join(root, 'vrcx-patched'), stdio: 'inherit' }
);
process.exit(run.status ?? 1);
