/**
 * Stages the lightweight desktop agent distribution: the windowless Node
 * agent, the state host, the built desktop renderer bundle, the .NET backend
 * and runtime, the production Node modules both Node processes need, and the
 * launcher/desktop/systemd/Windows install files. It is the Phase 4/5
 * packaging step alongside the Electron AppImage/installer.
 *
 * Usage:
 * node scripts/lightweight-package.mts [--rid=linux-x64] [--out=dist/lightweight]
 * [--version=<fork version>] [--no-runtime]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name: string, fallback: string | undefined = undefined): string | undefined {
    const prefix = `--${name}=`;
    return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length) ?? fallback;
}

function readForkVersion(): string {
    const tagMatch = /^v(\d{8}\.\d+\.\d+)$/.exec(process.env.GITHUB_REF_NAME ?? '');
    if (tagMatch) {
        return tagMatch[1];
    }
    const vrcxVersion = fs.readFileSync(path.join(repoRoot, 'vrcx', 'Version'), 'utf8').trim();
    const forkVersion = fs.readFileSync(path.join(repoRoot, 'server', 'VERSION'), 'utf8').trim();
    return `${vrcxVersion.replaceAll('.', '')}.${forkVersion}`;
}

function ridFromHost(): string {
    const os = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'osx' : 'linux';
    return `${os}-${process.arch}`;
}

const rid = arg('rid', ridFromHost());
const version = arg('version', readForkVersion());
const outRoot = path.resolve(repoRoot, arg('out', path.join('dist', 'lightweight')));
const includeRuntime = !process.argv.includes('--no-runtime');
const name = `VRCX-Headless-Agent_${version}_${rid}`;
const staging = path.join(outRoot, name);

function copy(relative: string, targetRelative = relative) {
    const source = path.join(repoRoot, relative);
    const target = path.join(staging, targetRelative);
    if (!fs.existsSync(source)) {
        throw new Error(`Missing packaging input: ${relative}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true, dereference: false });
}

function copyResolvedPackage(packageName: string, targetRelative: string) {
    const source = fs.realpathSync(path.join(repoRoot, 'node_modules', packageName));
    const target = path.join(staging, targetRelative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true, dereference: false });
}

function write(relative: string, content: string, mode = 0o644) {
    const target = path.join(staging, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { encoding: 'utf8', mode });
    try {
        fs.chmodSync(target, mode);
    } catch {
        // Windows has no Unix modes.
    }
}

function stageNodeModules() {
    const rootNodeModules = path.join(repoRoot, 'node_modules');
    const raw = execFileSync(
        'pnpm',
        ['--filter', 'vrcx-headless-server', 'list', '--prod', '--depth', 'Infinity', '--json'],
        {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024
        }
    );
    const listed = JSON.parse(raw)[0]?.dependencies ?? {};
    const entries = new Set<string>();
    const topLevel = new Map<string, string>();

    function visit(dependencies: Record<string, any>, direct: boolean) {
        for (const [packageName, info] of Object.entries(dependencies ?? {})) {
            if (!info || typeof info.path !== 'string') {
                continue;
            }
            const relative = path.relative(rootNodeModules, info.path).split(path.sep);
            const pnpmIndex = relative.indexOf('.pnpm');
            if (pnpmIndex >= 0 && relative[pnpmIndex + 1]) {
                entries.add(relative[pnpmIndex + 1]);
            }
            if (!topLevel.has(packageName) || direct) {
                topLevel.set(packageName, relative.join('/'));
            }
            if (info.dependencies) {
                visit(info.dependencies, false);
            }
        }
    }
    visit(listed, true);

    // Deduped entries in pnpm's JSON omit their dependency links, so walk
    // each entry's node_modules symlinks to collect the full closure.
    const pending = [...entries];
    const scanned = new Set<string>();
    while (pending.length > 0) {
        const entry = pending.pop();
        if (!entry || scanned.has(entry)) {
            continue;
        }
        scanned.add(entry);
        const modules = path.join(rootNodeModules, '.pnpm', entry, 'node_modules');
        let children: fs.Dirent[] = [];
        try {
            children = fs.readdirSync(modules, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const child of children) {
            const candidates = child.name.startsWith('@')
                ? fs.readdirSync(path.join(modules, child.name), { withFileTypes: true }).map((item) => ({
                      name: `${child.name}/${item.name}`,
                      isSymbolicLink: () => item.isSymbolicLink(),
                      isDirectory: () => item.isDirectory()
                  }))
                : [child];
            for (const candidate of candidates) {
                const full = path.join(modules, candidate.name);
                try {
                    if (candidate.isSymbolicLink() || candidate.isDirectory()) {
                        const real = fs.realpathSync(full);
                        const relative = path.relative(rootNodeModules, real).split(path.sep);
                        if (relative[0] === '.pnpm' && relative[1] && !scanned.has(relative[1])) {
                            pending.push(relative[1]);
                        }
                    }
                } catch {
                    // A platform-specific optional package not installed here.
                }
            }
        }
    }
    for (const entry of scanned) {
        const source = path.join(rootNodeModules, '.pnpm', entry);
        if (!fs.existsSync(source)) {
            continue;
        }
        const target = path.join(staging, 'node_modules', '.pnpm', entry);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.cpSync(source, target, { recursive: true, dereference: false });
    }
    for (const [packageName, relativePath] of topLevel) {
        const target = path.join(staging, 'node_modules', packageName);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const source = path.join(staging, 'node_modules', relativePath);
        const link = path.relative(path.dirname(target), source);
        fs.symlinkSync(link, target, 'junction');
    }
}

export function stage() {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });

    copy('client-desktop');
    copy('client-web');
    copy('shared');
    copy('overlay/src-electron');
    copy('server/src');
    copy('server/aliases.ts');
    copy('server/hooks.mts');
    copy('server/package.json');
    copy('server/VERSION');
    copy('vrcx/src');
    copy('vrcx/src-electron');
    copy('vrcx/client-desktop');
    copy('vrcx/build/html');
    copy('vrcx/build/Electron', 'vrcx/build/Electron');
    copy('vrcx/Version');
    copy('vrcx/package.json');
    copy('vrcx/images/VRCX.png');
    if (fs.existsSync(path.join(repoRoot, 'vrcx', 'images', 'VRCX.ico'))) {
        copy('vrcx/images/VRCX.ico');
    }
    if (fs.existsSync(path.join(repoRoot, 'vrcx', 'images', 'VRCX_notify.png'))) {
        copy('vrcx/images/VRCX_notify.png');
    }
    // Strip the .NET output for other RIDs and build intermediates, keeping the target RID and runtime.
    const electronRoot = path.join(staging, 'vrcx', 'build', 'Electron');
    for (const entry of fs.readdirSync(electronRoot, { withFileTypes: true })) {
        const full = path.join(electronRoot, entry.name);
        if (entry.isDirectory() && entry.name.startsWith('linux-') && entry.name !== rid) {
            fs.rmSync(full, { recursive: true, force: true });
        }
        if (entry.isDirectory() && entry.name.startsWith('win-') && entry.name !== rid) {
            fs.rmSync(full, { recursive: true, force: true });
        }
        if (entry.isDirectory() && entry.name.startsWith('osx-') && entry.name !== rid) {
            fs.rmSync(full, { recursive: true, force: true });
        }
        if (entry.name.startsWith('obj') || entry.name.startsWith('bin')) {
            fs.rmSync(full, { recursive: true, force: true });
        }
    }
    if (!includeRuntime) {
        fs.rmSync(path.join(electronRoot, 'dotnet-runtime'), { recursive: true, force: true });
    }

    write(
        'package.json',
        `${JSON.stringify({ name: 'vrcx-headless-agent', version, private: true, license: 'MIT' }, null, 4)}\n`
    );
    stageNodeModules();
    copyResolvedPackage('node-api-dotnet', 'node_modules/node-api-dotnet');
    copyResolvedPackage('qrcode-generator', 'vrcx/node_modules/qrcode-generator');

    copy('client-desktop/packaging', 'packaging');

    write(
        'bin/vrcx-agent',
        `#!/bin/sh
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
exec "\${VRCX_NODE:-node}" --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "$DIR/client-desktop/agent/main.mts" "$@"
`,
        0o755
    );
    write(
        'bin/vrcx-agent.cmd',
        `@echo off\r\nsetlocal\r\nset DIR=%~dp0..\r\nif "%VRCX_NODE%"=="" set VRCX_NODE=node\r\n"%VRCX_NODE%" --disable-warning=ExperimentalWarning --disable-warning=MODULE_TYPELESS_PACKAGE_JSON "%DIR%\\client-desktop\\agent\\main.mts" %*\r\n`,
        0o755
    );

    console.log(`Staged lightweight agent at ${staging}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    stage();
}
