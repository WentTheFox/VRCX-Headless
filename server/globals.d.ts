/// <reference types="vite/client" />
/**
 * Ambient declarations for the compile-time and native globals that `vrcx-patched/src/**`
 * is written against (Vite `define`s, the desktop shell's `AppApi` and friends).
 * Their real types live in upstream's untyped JS, so the fork code sees them as `any`.
 */
declare var VERSION: string;
declare var LINUX: boolean;
declare var WINDOWS: boolean;
declare var NIGHTLY: boolean;
declare var AppApi: any;
declare var LogWatcher: any;
declare var Discord: any;
declare var AssetBundleManager: any;
declare var VRCXStorage: any;

interface Window {
    [key: string]: any;
}
