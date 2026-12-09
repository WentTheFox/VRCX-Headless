/**
 * Starts the real `serve` command as a child process against a scratch
 * database, pointed at the fake VRChat.
 *
 * Two guards, because on a developer machine the server's defaults are the
 * user's live `VRCX.sqlite3` and the real internet:
 *
 * - `assertScratch` refuses to start unless `VRCX_DATABASE` and `VRCX_DATA_DIR` both resolve, through any symlink, inside
 *   the test's own temporary directory.
 * - The child's environment cuts every network path but loopback: the boot-time web bundle check is off, and any other
 *   outbound request goes to a loopback proxy that refuses it, so it fails in the test instead of leaving the machine.
 *   With a fake, the fake is that proxy and lists what it refused (`offLoopback`); without one, a closed port is.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { generateTotpSecret } from '../../src/totp.ts';
import type { FakeVRChat } from './fake-vrchat.ts';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** `serve` reaches "Serving on" in about 2 s locally against the fake; a busy CI runner can take up to two minutes. */
export const BOOT_TIMEOUT_MS = 150_000;

const DATABASE_FILE = 'VRCX.sqlite3';

/** A port nothing listens on: the proxy every non-loopback request is sent to. */
const CLOSED_PROXY = 'http://127.0.0.1:9';

/** Inherited variables that would point the child at real data, a real account or the network. */
const SCRUBBED_ENV = /^(VRCX_|VRCHAT_|AVTRDB_|GITHUB_TOKEN$|GH_TOKEN$|NODE_OPTIONS$|(HTTPS?|ALL|NO)_PROXY$)/i;

export type ScratchDir = { dir: string; dataDir: string; databasePath: string; remove: () => void };

/** A fresh temporary directory with a data directory inside it. */
export function makeScratchDir(prefix = 'vrcx-harness-'): ScratchDir {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
    const dataDir = path.join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    return {
        dir,
        dataDir,
        databasePath: path.join(dataDir, DATABASE_FILE),
        remove: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    };
}

/** `realpathSync` for a path that may not exist yet: resolves its deepest existing ancestor. */
function realpathLoose(target: string): string {
    const missing: string[] = [];
    let current = path.resolve(target);
    while (!existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) {
            break;
        }
        missing.unshift(path.basename(current));
        current = parent;
    }
    return path.join(realpathSync(current), ...missing);
}

function isInside(dir: string, target: string): boolean {
    const relative = path.relative(dir, target);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Throws unless the environment's database and data directory both resolve
 * inside `dir`, symlinks followed.
 */
export function assertScratch(env: NodeJS.ProcessEnv, dir: string): void {
    const root = realpathSync(dir);
    for (const name of ['VRCX_DATABASE', 'VRCX_DATA_DIR']) {
        const value = env[name];
        if (!value) {
            throw new Error(`Refusing to start the server: ${name} is not set, so it would use the real data`);
        }
        const resolved = realpathLoose(value);
        if (!isInside(root, resolved)) {
            throw new Error(`Refusing to start the server: ${name} (${resolved}) is not inside ${root}`);
        }
    }
}

/** A port free at the time of asking. `serve` prints the port it was given, so it cannot be 0. */
export function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address() as net.AddressInfo;
            probe.close(() => resolve(port));
        });
    });
}

/**
 * A child's environment: the parent's, less anything that names real data or
 * an account, with every request off loopback sent to a proxy that refuses it.
 */
export function clientEnv(extra: NodeJS.ProcessEnv = {}, proxy: string = CLOSED_PROXY): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!SCRUBBED_ENV.test(key)) {
            env[key] = value;
        }
    }
    return {
        ...env,
        VRCX_LOG_LEVEL: 'warn',
        NODE_USE_ENV_PROXY: '1',
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        NO_PROXY: '127.0.0.1,localhost',
        ...extra
    };
}

/**
 * The server's environment: {@link clientEnv} plus the scratch paths, no
 * startup backups and no web bundle check.
 */
export function harnessEnv(
    scratch: ScratchDir,
    extra: NodeJS.ProcessEnv = {},
    proxy: string = CLOSED_PROXY
): NodeJS.ProcessEnv {
    const env = clientEnv(
        {
            VRCX_DATABASE: scratch.databasePath,
            VRCX_DATA_DIR: scratch.dataDir,
            VRCX_DB_BACKUPS: '0',
            VRCX_WEB_BUNDLE_UPDATE: '0',
            ...extra
        },
        proxy
    );
    assertScratch(env, scratch.dir);
    return env;
}

type RunResult = { code: number | null; stdout: string; stderr: string };

function cliArgs(args: string[], preloads: string[] = []): string[] {
    return [
        '--disable-warning=ExperimentalWarning',
        ...preloads.flatMap((preload) => ['--import', preload]),
        '--import',
        './server/register-hooks.mts',
        'server/src/cli.ts',
        ...args
    ];
}

/** Runs a CLI command to completion in the harness environment. */
export function runCli(args: string[], env: NodeJS.ProcessEnv, timeoutMs = BOOT_TIMEOUT_MS): Promise<RunResult> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, cliArgs(args), { cwd: repoRoot, env, stdio: 'pipe' });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`\`${args[0]}\` did not finish in ${timeoutMs} ms\n${stdout}\n${stderr}`));
        }, timeoutMs);
        child.once('error', reject);
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}

export type Template = { scratch: ScratchDir; fake: FakeVRChat };

/**
 * A database migrated and logged in to the fake's account, with the saved
 * credentials and cookie jar pointing at the fake. Made once per test run;
 * each server starts from a copy.
 *
 * @param [options] `database`: start from a copy of this file instead of an empty one
 */
export async function prepareTemplateDatabase(
    fake: FakeVRChat,
    { database }: { database?: string } = {}
): Promise<Template> {
    const scratch = makeScratchDir('vrcx-harness-template-');
    if (database) {
        // A copy of an existing file, such as the large database; the migration below then finds nothing to do.
        cpSync(database, scratch.databasePath);
    }
    const env = harnessEnv(scratch, { VRCHAT_PASSWORD: fake.account.password }, fake.origin);
    const steps = [
        ['migrate', '--create'],
        ['login', `--username=${fake.account.username}`, `--endpoint=${fake.apiBase}`, `--websocket=${fake.wsBase}`]
    ];
    try {
        for (const args of steps) {
            const result = await runCli(args, env);
            if (result.code !== 0) {
                throw new Error(`\`${args.join(' ')}\` exited ${result.code}\n${result.stdout}\n${result.stderr}`);
            }
        }
    } catch (err) {
        scratch.remove();
        throw err;
    }
    return { scratch, fake };
}

export type ServerUnderTest = {
    origin: string;
    port: number;
    totpSecret: string;
    scratch: ScratchDir;
    /** The template it started from; its fake is the server's proxy. */
    template?: Template;
    child: ChildProcess;
    /** Everything the child wrote, stdout and stderr interleaved. */
    logs: () => string;
    /** Resolves with the exit code once the child has exited. */
    exited: Promise<number | null>;
    kill: (signal?: NodeJS.Signals) => Promise<number | null>;
    /** A graceful stop where the platform has one; on Windows, where a child gets no SIGTERM, a kill. */
    stop: () => Promise<number | null>;
};

export type StartServerOptions = {
    template?: Template;
    env?: NodeJS.ProcessEnv;
    /** Modules loaded with `--import` before the server's own hooks. */
    preloads?: string[];
    timeoutMs?: number;
};

/**
 * Starts `serve` on loopback and a free port, from a copy of the template
 * database when one is given. Resolves on its "Serving on" line.
 */
export async function startServer({
    template,
    env: extraEnv = {},
    preloads = [],
    timeoutMs = BOOT_TIMEOUT_MS
}: StartServerOptions = {}): Promise<ServerUnderTest> {
    const scratch = makeScratchDir();
    if (template) {
        cpSync(template.scratch.dataDir, scratch.dataDir, {
            recursive: true,
            filter: (source) => !source.endsWith('.lock')
        });
    }
    try {
        return await startServerIn(scratch, template, extraEnv, preloads, timeoutMs, {
            port: await freePort(),
            totpSecret: generateTotpSecret()
        });
    } catch (err) {
        scratch.remove();
        throw err;
    }
}

/**
 * Starts `serve` again on a stopped or killed server's database, port and
 * TOTP secret, as an operator's restart does: clients keep their address and
 * their sessions, which the database holds.
 *
 * @param [options] The environment and preloads for the new process; the previous ones are not kept
 */
export async function restartServer(
    previous: ServerUnderTest,
    { template = previous.template, env = {}, preloads = [], timeoutMs = BOOT_TIMEOUT_MS }: StartServerOptions = {}
): Promise<ServerUnderTest> {
    await previous.kill();
    return startServerIn(previous.scratch, template, env, preloads, timeoutMs, {
        port: previous.port,
        totpSecret: previous.totpSecret
    });
}

async function startServerIn(
    scratch: ScratchDir,
    template: Template | undefined,
    extraEnv: NodeJS.ProcessEnv,
    preloads: string[],
    timeoutMs: number,
    { port, totpSecret }: { port: number; totpSecret: string }
): Promise<ServerUnderTest> {
    const env = harnessEnv(
        scratch,
        {
            VRCX_SERVER_HOST: '127.0.0.1',
            VRCX_SERVER_PORT: String(port),
            VRCX_SERVER_TOTP_SECRET: totpSecret,
            ...extraEnv
        },
        template?.fake.origin
    );
    assertScratch(env, scratch.dir);

    const child = spawn(process.execPath, cliArgs(['serve'], preloads), { cwd: repoRoot, env, stdio: 'pipe' });
    let output = '';
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));

    await new Promise<void>((resolve, reject) => {
        // Rejected once the child has exited, so the caller can remove its files.
        let timedOut = false;
        const timer = setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
        }, timeoutMs);
        const onData = (chunk: Buffer) => {
            output += chunk;
            if (output.includes('Serving on ')) {
                clearTimeout(timer);
                resolve();
            }
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        void exited.then((code) => {
            clearTimeout(timer);
            reject(
                new Error(
                    timedOut
                        ? `serve did not reach "Serving on" in ${timeoutMs} ms\n${output}`
                        : `serve exited ${code} before "Serving on"\n${output}`
                )
            );
        });
    });

    const kill = async (signal: NodeJS.Signals = 'SIGKILL') => {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill(signal);
        }
        return exited;
    };

    return {
        origin: `http://127.0.0.1:${port}`,
        port,
        totpSecret,
        scratch,
        template,
        child,
        logs: () => output,
        exited,
        kill,
        stop: () => kill(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
    };
}

/**
 * Waits until a server started with `LOOP_MONITOR` has gone a whole `quietMs` with no event-loop block of
 * `thresholdMs` or more, so a measurement that follows is not mixed with boot's own work.
 */
export async function waitForQuietLoop(
    server: ServerUnderTest,
    { quietMs = 1_000, thresholdMs = 20, timeoutMs = 120_000 } = {}
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const mark = server.logs().length;
        await new Promise((resolve) => setTimeout(resolve, quietMs));
        const longest = longestLoopBlock(server.logs().slice(mark));
        if (longest !== null && longest < thresholdMs) {
            return;
        }
        if (Date.now() > deadline) {
            throw new Error(`The server's event loop was not quiet for ${quietMs} ms within ${timeoutMs} ms`);
        }
    }
}

/** The preload that reports event-loop blocks; pass it in `startServer`'s `preloads`. */
export const LOOP_MONITOR = './server/test/harness/loop-monitor.mts';

/**
 * The longest event-loop block `LOOP_MONITOR` reported in `logs`.
 *
 * @returns Milliseconds, or null when it reported nothing
 */
export function longestLoopBlock(logs: string): number | null {
    let longest: number | null = null;
    for (const match of logs.matchAll(/^loop-monitor window-max-ms=([\d.]+)$/gm)) {
        longest = Math.max(longest ?? 0, Number(match[1]));
    }
    return longest;
}
