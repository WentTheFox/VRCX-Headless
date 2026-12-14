/**
 * Test-only preload (`--import`, before `server/register-hooks.mts`) that
 * records every module resolution as `{ specifier, parentURL, url }`, one
 * JSON object per line, in the file named by `VRCX_MODULE_RECORD`.
 *
 * Synchronous hooks (`registerHooks`) run in the main thread ahead of the
 * alias hook, which `register-hooks.mts` installs on the loader thread, so
 * `url` is the answer after aliasing.
 *
 * Each record is written as it is made rather than on exit: on Windows a
 * child is killed, not stopped, and runs no exit handler.
 *
 * Only the main thread records. A worker runs its process's preloads again,
 * and reopening the file there would empty it.
 */
import { closeSync, openSync, writeSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { isMainThread } from 'node:worker_threads';

const target = process.env.VRCX_MODULE_RECORD;
if (!target) {
    throw new Error('module-recorder: set VRCX_MODULE_RECORD to the file to write');
}
if (isMainThread) {
    record(target);
}

/** A `data:` URL carries a whole module's source; its scheme is all a check needs. */
function shorten(value: string): string {
    return value.startsWith('data:') ? 'data:' : value;
}

function record(file: string) {
    const fd = openSync(file, 'w');
    const seen = new Set<string>();
    registerHooks({
        resolve(specifier, context, nextResolve) {
            const result = nextResolve(specifier, context);
            const entry = {
                specifier: shorten(specifier),
                parentURL: context.parentURL ? shorten(context.parentURL) : null,
                url: shorten(result.url)
            };
            const line = JSON.stringify(entry);
            if (!seen.has(line)) {
                seen.add(line);
                writeSync(fd, `${line}\n`);
            }
            return result;
        }
    });

    process.once('exit', () => closeSync(fd));
}
