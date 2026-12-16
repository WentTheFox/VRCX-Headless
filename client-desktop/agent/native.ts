/**
 * Loads the .NET side of the desktop client into the headless Node agent,
 * the same way `vrcx/src-electron/main.js` does inside Electron: the
 * `VRCX-Headless.cjs` node-api-dotnet host assembly, then the native
 * `InteropApi` objects. SQLite and WebApi are deliberately not initialised —
 * the headless server owns both.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export type InteropObject = Record<string, any>;

export type InteropApiLike = {
    getDotNetObject(name: string): InteropObject;
    callMethod(className: string, methodName: string, args: unknown[]): unknown;
};

export type NativeRuntime = {
    interopApi: InteropApiLike;
    storage: InteropObject & { Get(key: string): string; Set(key: string, value: string): void; Save(): void };
    AppApi: InteropObject;
    LogWatcher: InteropObject & { Exit?(): void };
    Discord: InteropObject & { Exit?(): void };
    SystemMonitor: InteropObject;
    AppApiVr: InteropObject;
};

/** The RuntimeIdentifier the .NET build uses (`linux-x64`, `win-x64`, ...). */
export function getRid(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
    const osMap: Record<string, string> = {
        win32: 'win',
        darwin: 'osx',
        linux: 'linux',
        freebsd: 'linux',
        openbsd: 'linux'
    };
    const archMap: Record<string, string> = { x64: 'x64', arm64: 'arm64' };
    return `${osMap[platform] ?? platform}-${archMap[arch] ?? arch}`;
}

export function defaultAppPath(): string {
    // client-desktop/agent/native.ts -> repository root
    return path.resolve(import.meta.dirname, '..', '..');
}

export function defaultAssemblyPath(appPath: string = defaultAppPath(), rid: string = getRid()): string {
    return path.join(appPath, 'vrcx', 'build', 'Electron', rid, 'VRCX-Headless.cjs');
}

export function readAppVersion(appPath: string = defaultAppPath()): string {
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(appPath, 'vrcx', 'package.json'), 'utf8'));
        return `VRCX Headless ${pkg.version}`;
    } catch {
        return 'VRCX Headless Agent';
    }
}

export type LoadNativeOptions = {
    appPath?: string;
    rid?: string;
    assemblyPath?: string;
    interopApiPath?: string;
    version?: string;
    args?: string[];
    /** A folder containing the bundled .NET runtime, as Electron's resources do. */
    dotnetRoot?: string;
};

/**
 * Loads the native assembly and initialises the Electron-side .NET objects
 * the agent needs. Returns the objects as node-api-dotnet exposes them.
 */
export function loadNativeRuntime(options: LoadNativeOptions = {}): NativeRuntime {
    const appPath = options.appPath ?? defaultAppPath();
    const dotnetRoot = options.dotnetRoot ?? path.join(appPath, 'vrcx', 'build', 'Electron', 'dotnet-runtime');
    if (dotnetRoot && fs.existsSync(dotnetRoot)) {
        process.env.DOTNET_ROOT = dotnetRoot;
        process.env.PATH = `${dotnetRoot}${path.delimiter}${process.env.PATH}`;
    }
    const assemblyPath = options.assemblyPath ?? defaultAssemblyPath(appPath, options.rid);
    if (!fs.existsSync(assemblyPath)) {
        throw new Error(
            `The .NET backend was not found at ${assemblyPath}. Build it with:` +
                ` dotnet build 'vrcx/Dotnet/VRCX-Electron.csproj' -p:Configuration=Release -r ${getRid()}`
        );
    }
    require(assemblyPath);
    const InteropApi = require(options.interopApiPath ?? path.join(appPath, 'vrcx', 'src-electron', 'InteropApi.js'));
    const interopApi = new InteropApi();
    const program = interopApi.getDotNetObject('ProgramElectron');
    program.PreInit(options.version ?? readAppVersion(appPath), options.args ?? process.argv.slice(1));
    const storage = interopApi.getDotNetObject('VRCXStorage');
    storage.Load();
    program.Init();

    const AppApi = interopApi.getDotNetObject('AppApiElectron');
    AppApi.Init();
    const Discord = interopApi.getDotNetObject('Discord');
    Discord.Init();
    const LogWatcher = interopApi.getDotNetObject('LogWatcher');
    LogWatcher.Init();
    const SystemMonitor = interopApi.getDotNetObject('SystemMonitorElectron');
    SystemMonitor.Init();
    const AppApiVr = interopApi.getDotNetObject('AppApiVrElectron');
    AppApiVr.Init();

    return { interopApi, storage, AppApi, LogWatcher, Discord, SystemMonitor, AppApiVr };
}
