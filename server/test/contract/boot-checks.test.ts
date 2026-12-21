import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { ModuleRecord } from '../harness/one-copy.ts';
import {
    bootLogProblems,
    dependencyProblems,
    imageCopyProblems,
    lockedVersion,
    settleThenStop,
    viewModuleProblems
} from './boot-checks.ts';

const root = path.resolve('/repo');
const upstreamSrc = path.join(root, 'vrcx-patched', 'src');
const url = (...parts: string[]) => pathToFileURL(path.join(root, ...parts)).href;

function record(specifier: string, parent: string, target: string): ModuleRecord {
    return { specifier, parentURL: parent, url: target };
}

describe('bootLogProblems', () => {
    const serving = 'Serving on http://127.0.0.1:1234. Press Ctrl-C to stop.';

    it('passes a clean boot', () => {
        expect(bootLogProblems(`Listening on …\n${serving}\n`, [])).toEqual([]);
    });

    it('fails a missing module, a missing export and an unhandled rejection', () => {
        const logs = [
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/vrcx-patched/src/x.js'",
            "SyntaxError: The requested module './a.js' does not provide an export named 'b'",
            'ERROR Unhandled rejection (server continuing) TypeError: x is not a function',
            serving
        ].join('\n');
        expect(bootLogProblems(logs, [])).toEqual([
            expect.stringMatching(/^a missing module/),
            expect.stringMatching(/^a missing export/),
            expect.stringMatching(/^an unhandled rejection/)
        ]);
    });

    it('allows as many refused fetches as there were requests to status.vrchat.com, and no more', () => {
        const refused =
            'ERROR Unhandled rejection (server continuing) fetch failed (Request was cancelled.: UND_ERR_ABORTED Proxy response (403) !== 200 when HTTP Tunneling)';
        const logs = `${refused}\n${refused}\n${serving}`;
        const status = 'CONNECT status.vrchat.com:443';
        expect(bootLogProblems(logs, [status, status])).toEqual([]);
        expect(bootLogProblems(logs, [status])).toHaveLength(1);
    });

    it('fails any other request off loopback at boot', () => {
        const refused =
            'ERROR Unhandled rejection (server continuing) fetch failed (Request was cancelled.: UND_ERR_ABORTED Proxy response (403) !== 200 when HTTP Tunneling)';
        expect(bootLogProblems(`${refused}\n${serving}`, ['CONNECT api.vrchat.cloud:443'])).toEqual([
            'a request off loopback: CONNECT api.vrchat.cloud:443',
            expect.stringMatching(/^an unhandled rejection/)
        ]);
    });

    it('fails a log without "Serving on", and an empty log', () => {
        expect(bootLogProblems('Listening on …', [])).toEqual(['The boot log has no "Serving on" line']);
        expect(() => bootLogProblems('', [])).toThrow(/found no lines/);
    });
});

describe('viewModuleProblems', () => {
    const store = url('vrcx-patched', 'src', 'stores', 'feed.js');

    it('fails a view module loaded by a store', () => {
        const records = [
            record('./feed.js', url('server', 'src', 'app.ts'), store),
            record('../views/Feed/Feed.vue', store, url('vrcx-patched', 'src', 'views', 'Feed', 'Feed.vue')),
            record('../components/Thing.js', store, url('vrcx-patched', 'src', 'components', 'Thing.js'))
        ];
        expect(viewModuleProblems(records, upstreamSrc)).toEqual([
            'loaded vrcx-patched/src/components/Thing.js',
            'loaded vrcx-patched/src/views/Feed/Feed.vue'
        ]);
    });

    it('allows the game-log session builder', () => {
        const builder = url('vrcx-patched', 'src', 'views', 'GameLog', 'sessions', 'buildGameLogSessions.js');
        expect(viewModuleProblems([record('./x.js', store, builder)], upstreamSrc)).toEqual([]);
    });

    it('fails a record with no upstream module in it', () => {
        const records = [record('./a.ts', url('server', 'src', 'cli.ts'), url('server', 'src', 'a.ts'))];
        expect(() => viewModuleProblems(records, upstreamSrc)).toThrow(
            /found no loaded modules under vrcx-patched\/src/
        );
        expect(() => viewModuleProblems([], upstreamSrc)).toThrow(/found no/);
    });
});

describe('dependencyProblems', () => {
    const fromStore = url('vrcx-patched', 'src', 'stores', 'a.js');
    const vue = record('vue', fromStore, url('node_modules', 'vue', 'index.mjs'));
    const manifest = { dependencies: { vue: '^3.5.0' } };
    const lockfile = { dependencies: { vue: { specifier: '^3.5.0', version: '3.5.46(typescript@6.0.3)' } } };
    const version = (installed: string) => () => installed;

    it('passes a declared package at the locked version', () => {
        expect(dependencyProblems([vue], manifest, lockfile, version('3.5.46'))).toEqual([]);
    });

    it('fails an undeclared bare import', () => {
        const dayjs = record('dayjs', fromStore, url('node_modules', 'dayjs', 'index.js'));
        expect(dependencyProblems([vue, dayjs], manifest, lockfile, version('3.5.46'))).toEqual([
            expect.stringMatching(/^dayjs is imported by .* but not declared in server\/package.json$/)
        ]);
    });

    it('fails a version other than the locked one', () => {
        expect(dependencyProblems([vue], manifest, lockfile, version('3.5.40'))).toEqual([
            'vue 3.5.40 is installed; pnpm-lock.yaml pins 3.5.46'
        ]);
    });

    it('ignores imports between packages, aliases to shims and built-ins', () => {
        const inner = record(
            '@vue/shared',
            url('node_modules', 'vue', 'index.mjs'),
            url('node_modules', '@vue', 'shared', 'i.js')
        );
        const alias = record('vue-sonner', fromStore, url('server', 'src', 'shims', 'toast.ts'));
        const builtin = record('node:fs', fromStore, 'node:fs');
        expect(dependencyProblems([vue, inner, alias, builtin], manifest, lockfile, version('3.5.46'))).toEqual([]);
    });

    it('fails a record with no bare import of a package', () => {
        expect(() => dependencyProblems([], manifest, lockfile)).toThrow(/found no bare imports/);
    });

    it('strips the peer suffix from a locked version', () => {
        expect(lockedVersion('5.4.0(@vue/compiler-sfc@3.5.46)(vue@3.5.46)')).toBe('5.4.0');
        expect(lockedVersion('1.11.23')).toBe('1.11.23');
    });
});

describe('settleThenStop', () => {
    /** A child that stands in for `serve`: runs `source`, and is stopped by a kill. */
    function childServer(source: string) {
        const child = spawn(process.execPath, ['-e', source], { stdio: 'pipe' });
        let output = '';
        child.stderr.on('data', (chunk) => (output += chunk));
        const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
        return {
            child,
            exited,
            logs: () => output,
            stop: async () => {
                child.kill('SIGKILL');
                return exited;
            }
        };
    }

    it('stops a server that stayed up', async () => {
        const server = childServer('setInterval(() => {}, 1000)');
        await settleThenStop(server, 300);
        expect(server.child.signalCode ?? server.child.exitCode).not.toBeNull();
    });

    it('fails when the server crashes during the wait', async () => {
        const server = childServer("throw new Error('late failure')");
        // Crashed, its output read, before the wait starts: a child on a timer could still be starting when a loaded
        // machine's wait ran out, and the wait would then report a server that stayed up.
        await new Promise((resolve) => server.child.once('close', resolve));
        await expect(settleThenStop(server, 2_000)).rejects.toThrow(
            /serve exited \(1\) within 2000 ms[\s\S]*late failure/
        );
    });
});

describe('imageCopyProblems', () => {
    const dockerfile = [
        'FROM node:24 AS build',
        'COPY . .',
        'FROM node:24-slim AS runtime',
        'COPY --from=build /app/node_modules ./node_modules',
        'COPY server/ ./server/',
        'COPY shared ./shared',
        'COPY vrcx-patched/src ./vrcx-patched/src',
        'CMD ["node", "server/src/cli.ts"]'
    ].join('\n');
    const loaded = (...files: string[][]) =>
        files.map((parts) => record('x', url('server', 'src', 'cli.ts'), url(...parts)));

    // Passing proves the modules the boot loaded from copied directories, from node_modules (another stage) and
    // the test's own recorder pass, and that nothing else is flagged.
    it('passes modules the runtime stage copies, or that come from node_modules', () => {
        const records = [
            ...loaded(
                ['server', 'src', 'cli.ts'],
                ['shared', 'protocol', 'version.ts'],
                ['vrcx-patched', 'src', 'app.js']
            ),
            ...loaded(['node_modules', 'vue', 'index.js'], ['server', 'node_modules', 'zod', 'index.js']),
            ...loaded(['server', 'test', 'harness', 'recorder.ts']),
            record('node:fs', url('server', 'src', 'cli.ts'), 'node:fs')
        ];
        expect(imageCopyProblems(records, root, dockerfile)).toEqual([]);
    });

    // The failure that once shipped: a server module importing a helper from a directory the image leaves out.
    // Passing proves that file is named, once.
    it('names a loaded file outside what the runtime stage copies', () => {
        const records = loaded(
            ['server', 'src', 'cli.ts'],
            ['client-web', 'shims', 'settings-helpers.ts'],
            ['client-web', 'shims', 'settings-helpers.ts']
        );
        expect(imageCopyProblems(records, root, dockerfile)).toEqual([
            'the image does not copy client-web/shims/settings-helpers.ts'
        ]);
    });

    // Passing proves the check fails closed on a Dockerfile it cannot read the copies from, and on no records.
    it('fails closed', () => {
        const records = loaded(['server', 'src', 'cli.ts']);
        expect(imageCopyProblems(records, root, 'FROM node:24\nCOPY . .')).toEqual([
            'no runtime stage in the Dockerfile'
        ]);
        expect(imageCopyProblems(records, root, 'FROM node:24 AS runtime\nCOPY --from=build /a /a')).toEqual([
            'no COPY from the build context in the runtime stage'
        ]);
        expect(() => imageCopyProblems([], root, dockerfile)).toThrow(/found no/);
    });
});
