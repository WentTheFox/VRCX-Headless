/**
 * Installs the compile-time globals that Vite injects into `src/**` via its
 * `define` block (see src/vite.config.js), plus the minimal `window` surface
 * the data layer touches.
 *
 * Keep this in sync with the `define` block on every upstream merge — see the
 * change-detection checklist in CLAUDE.md.
 */
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { desktopAgent } from './agent.ts';
import { ShutdownError } from './db/gateway.ts';
import { runInLane } from './db/scopes.ts';
import { runAsCatchUp } from './ingest/catch-up-scope.ts';
import { log } from './log.ts';
import { NATIVE_ANSWERS, type NativeClass } from './native-answers.ts';
import { runAsServer } from './rpc-caller.ts';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * @returns The contents of the repo-root `Version` file
 */
export function readVersion(): string {
    try {
        return readFileSync(path.join(repoRoot, 'vrcx', 'Version'), 'utf8').trim();
    } catch {
        return '0.0.0';
    }
}

/**
 * The fork's own release counter — independent of `readVersion()` above,
 * which is upstream's date-based `Version` file and feeds the real VRChat
 * user-agent string (`Dotnet/Program.cs`'s `GetVersion()` contract, not
 * something to repurpose). `server/VERSION` holds `<minor>.<patch>`: MINOR
 * bumps on any change that needs the server container itself
 * redeployed/restarted to take effect (server/**, the shared src/services
 * data layer, DB schema); PATCH bumps on a client-only change (desktop/web
 * UI, Electron main process, Dotnet/AppApi/Electron) that needs no server
 * change at all — reset to `0` on every MINOR bump. The whole counter
 * resets to `1.0` on every upstream sync, since that happens far less often
 * than either kind of fork-only release does. See CLAUDE.md's "Server/
 * Docker versioning".
 *
 * @returns The contents of `server/VERSION`, e.g. `20.3`
 */
export function readForkVersion(): string {
    try {
        return readFileSync(path.join(repoRoot, 'server', 'VERSION'), 'utf8').trim();
    } catch {
        return '0.0';
    }
}

/**
 * Just the MINOR component of `readForkVersion()`'s output — what a desktop
 * client's update check groups releases by (CLAUDE.md: "the server should
 * tell clients to auto-update to PATCH versions under its MINOR version as
 * well") since a PATCH-only release never requires this server to actually
 * be redeployed, so the running server's own PATCH can legitimately lag
 * behind the newest one published for its MINOR.
 *
 * @param forkVersion `readForkVersion()`'s output, e.g. `20.3`
 * @returns E.g. `20`
 */
export function readForkMinorVersion(forkVersion: string): string {
    return forkVersion.split('.')[0];
}

/**
 * The server/Docker release version: real semver, so tooling that expects
 * it (docker/metadata-action's `type=semver` tag patterns, Renovate,
 * Watchtower, …) needs no special-casing, but with the VRCX base as the
 * *major* component rather than hidden in build metadata — e.g.
 * `20260718.1.0` for a first fork release against VRCX 2026.07.18. Safe as
 * a bare semver major with no leading-zero problem for the foreseeable
 * future (the leading digit is the year's own leading digit, non-zero
 * until year 10000), and — being fixed-width `YYYYMMDD` — it also sorts
 * correctly as a plain integer across dates without needing real semver
 * comparison. `readVersion()`'s dots are only for display; stripped here
 * because a semver identifier can't contain them. `forkVersion` already
 * carries both the MINOR and PATCH components (`readForkVersion()`'s
 * `<minor>.<patch>` shape), so this just joins the two halves.
 *
 * @param forkVersion `readForkVersion()`'s output, e.g. `20.3`
 * @param vrcxVersion `readVersion()`'s output, e.g. `2026.07.18`
 */
export function buildServerVersion(forkVersion: string, vrcxVersion: string): string {
    return `${vrcxVersion.replaceAll('.', '')}.${forkVersion}`;
}

/**
 * Reproduces `GetVersion()` in `Dotnet/Program.cs:67` — a 7-character
 * trailing segment marks a nightly build. VRChat rate-limits generic user
 * agents, so this is functional, not cosmetic. Was `server/src/vrchat.js`'s
 * own export before phase 2b step 7 deleted that scaffold; lives here now
 * since both `server/src/cli.ts` (display) and
 * `installWebSocketUserAgentPolyfill` below (the actual pipeline handshake)
 * need it.
 *
 * @param version Contents of the repo-root `Version` file
 */
export function buildUserAgent(version: string): string {
    const parts = String(version).trim().split('-');
    return parts.length > 0 && parts[parts.length - 1].length === 7 ? `VRCX Nightly ${version}` : `VRCX ${version}`;
}

/**
 * Node has `WebSocket` but not `CloseEvent`.
 *
 * This matters more than it looks: `src/services/websocket.js:118` handles
 * `socket.onerror` by *constructing* a CloseEvent and calling its own
 * `onclose` with it, and `onclose` is what schedules the 5 s reconnect. Without
 * the polyfill, a network error throws a ReferenceError inside the error
 * handler and the pipeline connection dies permanently instead of reconnecting.
 */
export function installCloseEventPolyfill() {
    if (typeof globalThis.CloseEvent === 'function') {
        return;
    }
    globalThis.CloseEvent = class CloseEvent extends Event {
        code: any;
        reason: any;
        wasClean: any;

        constructor(type: string, init: { code?: number; reason?: string; wasClean?: boolean } = {}) {
            super(type, init as EventInit);
            this.code = init.code ?? 0;
            this.reason = init.reason ?? '';
            this.wasClean = init.wasClean ?? false;
        }
    };
}

/**
 * Node's global `WebSocket` (undici) sends no default `User-Agent`, unlike a
 * browser, which always attaches its own. Cloudflare in front of
 * `pipeline.vrchat.cloud` drops the handshake silently without one —
 * confirmed by hand-rolling the HTTP upgrade over raw TLS during phase 2a:
 * succeeds with the header, never reaches `onopen` without it, surfacing
 * only as an immediate `onerror` + 1006 close and an endless 5 s reconnect
 * loop. `server/src/vrchat.js`'s own `PipelineConnection` (phase 2a) fixed
 * this by passing `{ headers: {...} }` on its own `new WebSocket()` call —
 * but phase 2b step 7 deleted that scaffold in favour of the real
 * `src/services/websocket.js:82`, which makes the identical bare
 * `new WebSocket(url)` call. Invariant 1 forbids editing that call site, so
 * this wraps the *global* constructor instead — confirmed live (2026-08-14):
 * `pipeline` failed with a `WebSocket Error` toast every 5s exactly like the
 * original bug, until this was added.
 *
 * Only patches the zero-options call shape (`new WebSocket(url)`), which is
 * the one real call site actually uses; a call that already passes its own
 * second argument is left alone rather than merged with, since nothing in
 * the closure does that today and guessing at a merge strategy for a case
 * that doesn't exist yet is more likely to be wrong than helpful.
 */
/** When a pipeline frame reached the socket, and when its handler started, in `performance.now()` milliseconds. */
export type PipelineFrameTiming = { arrivedAt: number; startedAt: number };

let pipelineFrameObserver: ((timing: PipelineFrameTiming) => void) | null = null;

/** Hears of every frame a wrapped socket delivers, for measuring how long frames wait. Null stops it. */
export function observePipelineFrames(observer: ((timing: PipelineFrameTiming) => void) | null) {
    pipelineFrameObserver = observer;
}

/**
 * Also runs each message handler in the database's interactive lane
 * (`db/scopes.ts`), so a pipeline frame's statements go ahead of background
 * work. Upstream assigns its handler once, as `socket.onmessage`
 * (`src/services/websocket.js`); a handler added with `addEventListener`
 * would not be in the lane, which a test of upstream's source guards.
 *
 * The `onopen` handler runs as the server's catch-up (`ingest/catch-up-scope.ts`):
 * after an unexpected close, upstream's handler refreshes notifications and
 * friends, and what that learns reaches clients tagged as catch-up.
 */
export function installWebSocketUserAgentPolyfill() {
    if ((globalThis.WebSocket as any)?.__vrcxUserAgentPatched) {
        return;
    }
    const NativeWebSocket = globalThis.WebSocket;
    const userAgent = buildUserAgent(readVersion());
    class UserAgentWebSocket extends NativeWebSocket {
        #onmessage: ((event: MessageEvent) => unknown) | null = null;
        #onopen: ((event: Event) => unknown) | null = null;

        get onopen() {
            return this.#onopen;
        }

        set onopen(handler: ((event: Event) => unknown) | null) {
            this.#onopen = typeof handler === 'function' ? handler : null;
            // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onopen; this setter is what wraps it
            super.onopen =
                typeof handler === 'function' ? (event: Event) => runAsCatchUp(() => handler.call(this, event)) : null;
        }

        constructor(url: string | URL, options?: any) {
            super(url, options === undefined ? { headers: { 'User-Agent': userAgent } } : options);
        }

        // undici may upgrade an idle keep-alive connection that a client's RPC
        // opened, and its events then carry that client's caller. The pipeline
        // is always the server's own, so every event (property handlers,
        // listeners and the timers they start) runs as the server.
        dispatchEvent(event: Event): boolean {
            return runAsServer(() => super.dispatchEvent(event));
        }

        get onmessage() {
            return this.#onmessage;
        }

        set onmessage(handler: ((event: MessageEvent) => unknown) | null) {
            this.#onmessage = typeof handler === 'function' ? handler : null;
            if (typeof handler !== 'function') {
                // oxlint-disable-next-line unicorn/prefer-add-event-listener -- clears the handler the setter installed
                super.onmessage = null;
                return;
            }
            // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onmessage; this setter is what wraps it
            super.onmessage = (event: MessageEvent) => {
                const startedAt = performance.now();
                pipelineFrameObserver?.({ arrivedAt: event.timeStamp, startedAt });
                return runInLane('interactive', () => handler.call(this, event));
            };
        }
    }
    (UserAgentWebSocket as any).__vrcxUserAgentPatched = true;
    globalThis.WebSocket = UserAgentWebSocket;
}

/**
 * How long one address of a host gets to finish its TCP handshake before Node
 * abandons it and tries the host's next address. See
 * `installConnectAttemptTimeout`.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2500;

/**
 * When a host has several addresses (`api.vrchat.cloud` has two IPv4 and two
 * IPv6), Node tries them one at a time and gives each only 250 ms to connect.
 * An attempt that runs out of time is closed, not left racing. In a container
 * with no IPv6 route the IPv6 addresses fail at once, which leaves the two
 * IPv4 addresses 250 ms each, and the request fails with:
 *
 *     fetch failed (ETIMEDOUT connect ETIMEDOUT 104.18.26.36:443
 *     ENETUNREACH connect ENETUNREACH 2606:4700::6812:1a24:443 ...)
 *
 * That `ETIMEDOUT` is Node's own 250 ms timer, not the kernel's connect
 * timeout (minutes) or undici's (10 s, reported as `UND_ERR_CONNECT_TIMEOUT`),
 * and the IPv6 lines are only the fallback after IPv4 was given up on. Two
 * things set the timer off:
 *
 * - A handshake that really takes longer than 250 ms (one dropped SYN: Linux resends it after 1 s);
 * - This process being busy. The timer and the "connected" event are both served by the event loop, timers first, so if
 *   synchronous work holds the loop for 250 ms the attempt is closed even though the kernel finished the handshake in 5
 *   ms.
 *
 * Found live (2026-12-05) in the deployed container, and it was the second:
 * handshakes measured from inside the container took 4-5 ms, while the
 * `seen_avatars` backfill was holding the loop for ~14 s at a time (fixed in
 * `seen-avatars.ts`; this raise alone would not have been enough for that).
 *
 * The default is process-wide, so this covers `fetch` (the WebApi shim, the
 * release lookups) and the pipeline `WebSocket` alike. It only ever raises the
 * value: a higher `--network-family-autoselection-attempt-timeout` in
 * `NODE_OPTIONS` is kept. 2.5 s covers one resent SYN or a stall of a couple
 * of seconds, and two IPv4 attempts still fit inside undici's 10 s connect
 * timeout. The cost is on a host whose IPv6 is configured but silently
 * dropped: falling back to IPv4 takes 2.5 s per new connection there instead
 * of 250 ms (`--dns-result-order=ipv4first` in `NODE_OPTIONS` avoids it).
 */
export function installConnectAttemptTimeout() {
    if (net.getDefaultAutoSelectFamilyAttemptTimeout() < CONNECT_ATTEMPT_TIMEOUT_MS) {
        net.setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
    }
}

/**
 * `src/stores/settings/appearance.js` calls
 * `window.matchMedia('(prefers-color-scheme: dark)').addEventListener(...)`
 * unconditionally at store-setup scope, to react to OS theme changes. There
 * is no OS theme here — `matches: false` (light) is a neutral, arbitrary
 * default, since nothing server-side actually reads it visually; the point
 * is only that the call doesn't throw and later `removeEventListener`
 * calls (e.g. on hot-reload) don't either.
 */
export function installMatchMediaPolyfill() {
    if (typeof globalThis.matchMedia === 'function') {
        return;
    }
    globalThis.matchMedia = (() => ({
        matches: false,
        media: '',
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {}
    })) as any;
}

/**
 * `VRCXStorage` (`VRCX.json`) is explicitly desktop-owned (CLAUDE.md §1 —
 * "genuinely machine-local: window geometry etc."), injected client-side by
 * `src/plugins/interopApi.js`, which the server never runs. But several
 * stores and coordinators reference the bare global directly regardless —
 * `src/stores/{vrcx,friend}.js`, `src/stores/settings/general.js`,
 * `src/coordinators/{memo,friendSync}Coordinator.js` (grepped) — and phase
 * 2b step 5's eager `createGlobalStores()` reaches every one of them at
 * store-setup time, not just on demand. There being no sensible
 * headless equivalent of "this machine's window position" is exactly why
 * this stays an in-memory stub rather than growing into real persistence:
 * `Get` after `Set` behaves consistently *within a process*, but nothing
 * survives a restart, matching upstream's own first-run behaviour when
 * `VRCX.json` doesn't exist yet (`Get` on an unset key returns `''`, which
 * `src/stores/vrcx.js:154` already treats as "not configured").
 *
 * `GetArray`/`SetArray`/`GetObject`/`SetObject` are upstream's own derived
 * methods, normally added by `src/services/jsonStorage.js`'s `init()` (only
 * called from the client-only `interopApi.js`) — reimplemented here
 * directly from `Get`/`Set` rather than importing that file, since nothing
 * else in it is needed and importing it would mean also reproducing the
 * `new vrcxJsonStorage(VRCXStorage)` client bootstrap sequence.
 */
export function installVrcxStoragePolyfill() {
    if (globalThis.VRCXStorage !== undefined) {
        return;
    }
    const data = new Map();
    globalThis.VRCXStorage = {
        async Get(key) {
            return data.get(key) ?? '';
        },
        async Set(key, value) {
            data.set(key, value);
        },
        async Save() {},
        async GetAll() {
            return JSON.stringify(Object.fromEntries(data));
        },
        Remove(key) {
            data.delete(key);
        },
        async GetArray(key) {
            try {
                const array = JSON.parse(data.get(key) ?? '[]');
                if (Array.isArray(array)) return array;
            } catch {
                // fall through to the [] default below
            }
            return [];
        },
        SetArray(key, value) {
            data.set(key, JSON.stringify(value));
        },
        async GetObject(key) {
            try {
                const object = JSON.parse(data.get(key) ?? '{}');
                if (object === Object(object)) return object;
            } catch {
                // fall through to the {} default below
            }
            return {};
        },
        SetObject(key, value) {
            data.set(key, JSON.stringify(value));
        }
    };
}

/**
 * Native methods whose last call is resent to a newly attached desktop agent,
 * keyed by the polyfill's class name. Each sets state that upstream only
 * re-sends when it changes, and sending it twice is harmless. Anything that
 * returns data, consumes something on the device or raises an alert must not
 * be listed.
 */
export const REPLAYED_AGENT_METHODS: Record<string, Set<string>> = {
    Discord: new Set(['SetAssets', 'SetActive']),
    AppApi: new Set(['SetVR'])
};

/**
 * What a native method not in `NATIVE_ANSWERS` does: under the tests it
 * throws, so a call the scan missed fails a test; in production it is logged
 * once per method and answers `undefined`, as every method did before the
 * table.
 */
let unlistedNativeMethod: 'throw' | 'warn' = process.env.VITEST ? 'throw' : 'warn';
const warnedUnlisted = new Set<string>();

/** Sets what an unlisted native method does; for tests of the production path. */
export function setUnlistedNativeMethod(mode: 'throw' | 'warn') {
    unlistedNativeMethod = mode;
    warnedUnlisted.clear();
}

function answerWithoutAgent(className: NativeClass, method: string): unknown {
    const answer = Object.hasOwn(NATIVE_ANSWERS[className], method) ? NATIVE_ANSWERS[className][method] : undefined;
    if (answer) {
        return answer();
    }
    const name = `${className}.${method}`;
    if (unlistedNativeMethod === 'throw') {
        throw new Error(`native method not in the answer table: ${name}`);
    }
    if (!warnedUnlisted.has(name)) {
        warnedUnlisted.add(name);
        log.warn(`native method not in the answer table: ${name}; answering undefined`);
    }
    return undefined;
}

/**
 * Shared `Proxy` factory behind `AppApi`/`LogWatcher`/`Discord`/
 * `AssetBundleManager` below. Each backs a C# object bound over CEF/Electron
 * IPC by `src/plugins/interopApi.js` (the client's only injection point) —
 * none has a headless equivalent, and none has a fixed method list worth
 * enumerating up front (every call site in `src/**` is a bare
 * `SomeGlobal.SomeMethod(...)`), so a `Proxy` answers arbitrary method names
 * instead of hand-listing all of them, same as phase 2b's original `AppApi`
 * shape.
 *
 * Phase 5 changes what happens when one of those methods is actually
 * called: if a desktop agent is connected (`server/src/agent.ts` — the
 * *real* `InteropApi.callMethod` running in an Electron main process
 * elsewhere), the call forwards there and returns whatever the real native
 * object answers. With no agent connected, it answers from
 * `NATIVE_ANSWERS` (`server/src/native-answers.ts`), so upstream sees what a
 * machine without VRChat would say: `VrcClosedGracefully` is true, so the
 * crash check never decides the game crashed. A method the table does not
 * list throws under the tests, and outside them is logged once at `warn` and
 * answers `undefined`.
 *
 * `overrides` are real, non-forwarded implementations that take priority
 * either way — `AppApi.GetVersion` is the one example, needed because
 * `src/stores/vrcxUpdater.js`'s update-check logic calls `.replace()` on the
 * result with no null-check, at store-setup scope, found live in phase 2b
 * by actually eager-instantiating every store and reading the next crash.
 */
function createAgentAwarePolyfill(
    className: NativeClass,
    overrides: Record<string, (...args: any[]) => Promise<any>> = {},
    agentClassName: string = className
): Record<string, any> {
    const cache = new Map();
    // Last args forwarded per method, replayed to a freshly attached agent
    // (see agent.ts's `'attach'` doc comment) so a real reconnect doesn't get
    // silently skipped by an upstream store's own "only if changed" guard,
    // which has no idea the native object behind the agent is now a
    // completely different instance. Only for the setters in
    // `REPLAYED_AGENT_METHODS`: replaying every method used to resend one-shot
    // calls too, such as the last overlay alert, or `GetLaunchCommand`, which
    // returns and clears a launch link waiting on the device.
    const replayed = REPLAYED_AGENT_METHODS[className] ?? new Set();
    const lastArgs = new Map();
    desktopAgent.on('attach', () => {
        for (const [prop, args] of lastArgs) {
            desktopAgent.call(agentClassName, prop, args).catch((err) => {
                log.debug(`${className}.${prop} replay to newly attached agent failed`, { err: err?.message });
            });
        }
    });
    return new Proxy(
        {},
        {
            get(_target, prop) {
                if (typeof prop !== 'string') {
                    return undefined;
                }
                if (prop in overrides) {
                    return overrides[prop];
                }
                let fn = cache.get(prop);
                if (!fn) {
                    fn = async (...args) => {
                        if (desktopAgent.isConnected()) {
                            if (replayed.has(prop)) {
                                lastArgs.set(prop, args);
                            }
                            return desktopAgent.call(agentClassName, prop, args);
                        }
                        return answerWithoutAgent(className, prop);
                    };
                    cache.set(prop, fn);
                }
                return fn;
            }
        }
    );
}

/**
 * ~81 methods spread across `Dotnet/AppApi/**` — screenshot handling, VR
 * overlay, registry, game-process detection, window focus, and so on. Every
 * call site found in the store/coordinator closure is fire-and-forget
 * (grepped — nothing reads a return value beyond `GetVersion`), so a
 * generic agent forward, or the answer table without one, is enough; `CheckGameRunning`,
 * `IPCAnnounceStart`, `FlashWindow` and `PopulateImageHosts` are the ones
 * actually reached on the server's normal paths (`updateLoop.js`,
 * `auth.js`, `userCoordinator.js`) rather than only from UI event handlers
 * that never fire headless, but none needed special handling once
 * confirmed.
 */
export function installAppApiPolyfill() {
    if (globalThis.AppApi !== undefined) {
        return;
    }
    // `AppApi` (Dotnet/AppApi/Common/AppApiCommonBase.cs) is an *abstract*
    // base class — there is no real .NET object by that literal name to
    // construct, only the concrete platform subclass. Found live: the
    // desktop's real `interopApi.callMethod('AppApi', 'CheckGameRunning', [])`
    // failed with a node-api-dotnet "No overload was found for the supplied
    // number of arguments (0)" on every `updateLoop` tick, even though the
    // real, concrete method takes zero arguments — because 'AppApi' itself
    // isn't an instantiable class. `AppApiElectron` (src-electron/main.js's
    // own `getDotNetObject('AppApiElectron')`) is the one this agent channel
    // always talks to — phase 5 has no CEF/Windows agent target.
    globalThis.AppApi = createAgentAwarePolyfill(
        'AppApi',
        { GetVersion: async () => NATIVE_ANSWERS.AppApi.GetVersion() },
        'AppApiElectron'
    );
}

/**
 * `Dotnet/LogWatcher.cs` — tails VRChat's local log files, structurally
 * something only the machine actually running VRChat can do.
 * `src/coordinators/gameLogCoordinator.js`'s `updateGameLog()` calls
 * `gameLogService.getAll()` → `LogWatcher.Get()` unconditionally (not
 * `LINUX`-gated, unlike `updateLoop.js`'s own `LogWatcher.GetLogLines()`
 * poll) — this is the concrete, already-reachable payoff for agent-aware
 * forwarding: no upstream edit needed to "unlock" it, it just starts doing
 * something instead of nothing once a desktop agent connects.
 */
export function installLogWatcherPolyfill() {
    if (globalThis.LogWatcher !== undefined) {
        return;
    }
    globalThis.LogWatcher = createAgentAwarePolyfill('LogWatcher');
}

/**
 * `Dotnet/Discord.cs` — Discord Rich Presence, native IPC to the local
 * Discord client. `src/stores/settings/discordPresence.js`'s
 * `updateDiscord()` calls `Discord.SetAssets`/`SetActive` unconditionally,
 * from `saveDiscordOption()` — same "already reachable, just inert until an
 * agent connects" shape as `LogWatcher` above.
 */
export function installDiscordPolyfill() {
    if (globalThis.Discord !== undefined) {
        return;
    }
    globalThis.Discord = createAgentAwarePolyfill('Discord');
}

/**
 * `Dotnet/AssetBundleManager.cs` — VRChat's local asset cache on disk,
 * equally structurally desktop-only.
 */
export function installAssetBundleManagerPolyfill() {
    if (globalThis.AssetBundleManager !== undefined) {
        return;
    }
    globalThis.AssetBundleManager = createAgentAwarePolyfill('AssetBundleManager');
}

/**
 * `src/stores/settings/notifications.js` calls `speechSynthesis.getVoices()`
 * at store-setup scope, and `.cancel()`/`.speak()` from its TTS actions.
 * This is CLAUDE.md §3.7's `speechSynthesis` entry ("phase 5: route to a
 * desktop agent") — real TTS output only ever makes sense coming out of a
 * speaker on someone's desktop, so this stays a stub through phase 2b
 * regardless; it exists only so eager store instantiation (step 5) doesn't
 * crash on the empty voice list, not as an attempt at the phase 5 routing.
 */
export function installSpeechSynthesisPolyfill() {
    if (globalThis.speechSynthesis !== undefined) {
        return;
    }
    globalThis.speechSynthesis = {
        getVoices: () => [],
        cancel() {},
        speak() {}
    } as any;
}

/**
 * A handful of stores touch `document.*` directly rather than through
 * `src/shared/utils/appActions.js` or `base/ui.js` (both already stubbed —
 * `server/src/shims/app-actions.ts`, `server/src/shims/base-ui.ts`):
 * `document.documentElement.classList` for CSS-class-driven UI density/
 * accessibility toggles (`src/stores/settings/appearance.js`, two call
 * sites reached eagerly at store-setup time), plus `getElementById` /
 * `querySelector` / `querySelectorAll` for one-off cleanup of injected
 * `<style>` tags and upload-button state (`src/stores/auth.js`,
 * `src/stores/gallery.js`, `src/coordinators/imageUploadCoordinator.js`).
 * Bounded surface, grepped across the whole store/coordinator closure —
 * extend it if a new call site shows up rather than reaching for jsdom.
 *
 * `createElement` is not one of those call sites — it exists because
 * `@vue/runtime-dom` (pulled in by the bare `'vue'` package, which is used
 * everywhere for `ref`/`computed`/`watch`) does `doc &&
 * doc.createElement("template")` at *module scope*, as a `<template>`
 * feature check, the moment anything imports `'vue'`. That's harmless while
 * `document` is `undefined` (the `&&` short-circuits) but breaks once this
 * polyfill makes `document` truthy without providing the one method that
 * gets called unconditionally at import time.
 */
export function installDocumentPolyfill() {
    if (globalThis.document !== undefined) {
        return;
    }
    const classList = {
        add() {},
        remove() {},
        toggle() {
            return false;
        },
        contains() {
            return false;
        }
    };
    function createElement() {
        return {
            classList,
            style: {},
            setAttribute() {},
            removeAttribute() {},
            appendChild() {},
            removeChild() {},
            addEventListener() {},
            removeEventListener() {}
        };
    }
    globalThis.document = {
        documentElement: { classList },
        createElement,
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => []
    } as any;
}

/**
 * `history` (the browser History API) is a Node-missing global `vue-router`
 * itself references — not `src/**` — so it never showed up in any grep of
 * this codebase and stayed undiscovered until a live `serve` run's own
 * console showed a cosmetic-looking `[VUE_ROUTER_R0011] Unexpected error
 * when starting the router` warning with no visible cause (`nostics`, the
 * diagnostic library vue-router uses, deliberately never prints
 * `Diagnostic.cause` — found by temporarily patching
 * `node_modules/vue-router/dist/vue-router.js` to log it, which surfaced
 * `ReferenceError: history is not defined` inside vue-router's own
 * `finalizeNavigation`).
 *
 * The real bug is upstream-of-upstream: vue-router's `history.state` read
 * is already guarded by its own `isBrowser` check
 * (`const state = !isBrowser ? {} : history.state`) — but `isBrowser` is
 * `typeof document !== 'undefined'`, and `installDocumentPolyfill()` above
 * makes that true on the server for unrelated reasons (`src/**` stores
 * touching `documentElement.classList` etc.). So vue-router's own
 * Node-safety check misfires here specifically *because* of one of this
 * file's other polyfills, and reaches for a global nothing installs.
 * `mountHeadlessApp()` (`server/src/app.ts`) uses `createMemoryHistory()`
 * exclusively — never `createWebHistory()`/`createWebHashHistory()`, the
 * only real consumers of most of the History API surface — so this is
 * scoped to the one property (`state`) that specific in-memory-history path
 * actually reads; the rest is filled in for shape-completeness, all inert.
 */
export function installHistoryPolyfill() {
    if (globalThis.history !== undefined) {
        return;
    }
    globalThis.history = {
        state: null,
        length: 0,
        scrollRestoration: 'auto',
        pushState() {},
        replaceState() {},
        go() {},
        back() {},
        forward() {}
    };
}

/**
 * `window.electron` is the Electron preload's bridge (`src-electron/preload.js`).
 * The server has no window, tray or toasts, but its store graph still reaches
 * a few outputs through it: `overlayDispatch.js`'s `desktopNotification` calls
 * `window.electron.desktopNotification` whenever the desktop-toast setting
 * the server read is "Always", "Outside VR" or "Game Closed" (the server
 * always looks like "game closed, outside VR"). With `window.electron`
 * undefined that threw, and the throw skipped the rest of the server's
 * handling of that notification, auto-accept and auto-decline included.
 *
 * Only these output methods are defined, each a logged no-op. A catch-all
 * would make code that feature-checks a bridge method (the fork's
 * `tempAutoAccept.js` checks `getTempAutoAccept`) believe it runs on a
 * desktop.
 */
function createInertElectron(): Record<string, (...args: unknown[]) => void> {
    const inert = {};
    for (const name of ['desktopNotification', 'flashWindow', 'setTrayIconNotification', 'updateVr']) {
        inert[name] = () => {
            log.debug(`window.electron.${name} suppressed (no window on the server)`);
        };
    }
    return inert;
}

/**
 * `window = globalThis` (the previous behaviour) makes `typeof window !==
 * 'undefined'` true everywhere, which defeats the SSR guards in
 * `@tanstack/query-core` and `@vueuse/core` — nothing in the current server
 * closure imports either yet, but that is exactly the kind of thing an
 * upstream merge adds without anyone noticing until it silently starts
 * running browser-only code paths here. `window` needs to stop being a
 * literal alias for `globalThis`, so that random properties *other* code
 * adds to `globalThis` (an unrelated library, a future polyfill) don't
 * silently leak onto `window` and vice versa.
 *
 * That is not the same thing as "narrow the property list", which was this
 * function's first version and turned out to be wrong: `services/
 * appConfig.js` (`$debug`, `utils`, `dayjs`), `services/database/index.js`
 * (`database`), `services/config.js` (`configRepository`), `services/
 * sqlite.js` (`sqliteService`), `services/webapi.js` (`webApiService`),
 * `services/gameLog.js` (`gameLogService`) and `api/index.js` (`request`)
 * all do `window.X = Y` at module load — and in a real browser, where
 * `window` *is* the global object, that assignment also creates a bare
 * top-level `X`. `src/**` relies on exactly that everywhere it reads one of
 * these as a plain identifier instead of `window.X` — found live, not
 * predicted: `stores/vrcxUpdater.js:304` reads bare `webApiService` and
 * threw `ReferenceError: webApiService is not defined` the first time
 * `whoami` actually exercised that code path (phase 2b step 7), because a
 * plain object narrowed to a fixed property list does not replicate that.
 *
 * So `window` is a `Proxy` instead: reads are narrow (only `matchMedia` and
 * `crypto` are seeded — see below), but every *write* through `window.X = Y`
 * mirrors onto `globalThis[X]` too, same as a real browser. This still
 * solves the actual SSR-guard problem (`globalThis` pollution from
 * elsewhere no longer appears on `window`, and `window` writes don't
 * silently become permanent globalThis fixtures except for the ones `src/**`
 * itself explicitly makes), while not breaking every bare-identifier read
 * of something `src/**` assigns onto `window` on purpose.
 *
 * The two reads seeded up front are `window.matchMedia`
 * (`stores/settings/appearance.js:529` — written across two lines,
 * `window\n    .matchMedia(...)`, easy to miss with a one-line grep) and
 * `window.crypto` (`services/security.js`, reached through `stores/auth.js`;
 * this is CLAUDE.md §8's own "carried forward" note — `window.crypto.subtle`
 * exists natively in Node). Must run after `installMatchMediaPolyfill()`,
 * which is what `globalThis.matchMedia` here actually resolves to. A third,
 * `window.electron`, is the inert bridge from `createInertElectron()` above.
 */
export function installNarrowWindowPolyfill() {
    if (globalThis.window !== undefined) {
        return;
    }
    const store: Record<string, any> = {
        matchMedia: globalThis.matchMedia,
        crypto: globalThis.crypto,
        electron: createInertElectron()
    };
    globalThis.window = new Proxy<any>(store, {
        set(target, prop, value) {
            target[prop] = value;
            if (typeof prop === 'string') {
                globalThis[prop] = value;
            }
            return true;
        }
    });
}

/**
 * A browser tab surviving an unhandled rejection is not a deliberate design
 * choice anyone made — it is just how the DOM event loop happens to work
 * (the tab logs it and keeps running). Node does not share that default: an
 * unhandled rejection with no listener registered crashes the whole process
 * (`node:internal/process/promises`'s own `triggerUncaughtException`). `serve`
 * and `pipeline` are meant to be long-running, and `src/**`'s reactive,
 * watcher-driven store graph (§8's phase 2b write-up — logins, relogins and
 * auto-login retries all run through `watch()` callbacks Vue itself invokes,
 * not something a caller can wrap in try/catch) produces exactly this shape
 * on a routine, expected failure: an expired VRChat session makes
 * `runHandleAutoLoginFlow` (`src/coordinators/authAutoLoginCoordinator.js`)
 * retry via a watcher-triggered call chain whose rejection has no listener,
 * killing the server outright over what a real browser tab would have shown
 * as a single "auto login failed" toast and nothing else. Mirrors the
 * existing browser/Electron `installUnhandledRejectionReporting()`
 * (`src/plugins/interopApi.js`, phase 6) — same "log and keep running"
 * choice, ported to Node's process-level event instead of `window`'s.
 */
export function installUnhandledRejectionReporting() {
    process.on('unhandledRejection', (reason) => {
        // A statement refused because the database is closing: expected
        // until the process exits, from work that cannot be stopped.
        if (reason instanceof ShutdownError) {
            return;
        }
        log.error('Unhandled rejection (server continuing)', reason);
    });
}

/**
 * Define `LINUX` / `WINDOWS` / `WEB` / `VERSION` / `NIGHTLY` as real globals
 * so that `src/**` — which references them as bare identifiers — can run
 * under Node.
 *
 * All three platform flags are false on the server: it is neither the
 * CEF/Windows build, the Electron/Linux build, nor the browser build.
 * `src/services/sqlite.js` branches only on `LINUX`, so this selects the
 * plain `SQLite.Execute` path; the shim in ./db/connection.ts implements
 * `ExecuteJson` too, so either value works. `WEB` was missing here entirely
 * until found live (2026-08-25): `src/stores/settings/general.js`'s
 * `initGeneralSettings()` reads it as a bare `if (!WEB)` guard around
 * `AppApi.SetStartup(...)` (patches/startup-and-host-os/system-startup.patch
 * edits that file), and a bare reference to an undefined global throws a
 * `ReferenceError` rather than evaluating falsy — caught by
 * `installUnhandledRejectionReporting()` below so it didn't crash the
 * server, but it did mean that guard's `AppApi.SetStartup` call was never
 * actually reached on the server.
 *
 * `HEADLESS` (a fork addition, not part of Vite's `define` block, so `src/**`
 * must read it defensively — `typeof HEADLESS !== 'undefined' && HEADLESS`,
 * never a bare reference) is `true` here and genuinely undefined everywhere
 * else, including the browser build (`WEB`): unlike `LINUX`/`WINDOWS`, this
 * isn't a platform identity a real client build could ever legitimately have,
 * so a bare reference outside the server would be a bug, not a false
 * negative. `src/stores/vrcxUpdater.js`'s one reference (§5) is what this
 * exists for — an update-check mechanism no headless process can act on.
 */
export function installGlobals() {
    installUnhandledRejectionReporting();
    installConnectAttemptTimeout();
    installCloseEventPolyfill();
    installWebSocketUserAgentPolyfill();
    installMatchMediaPolyfill();
    installVrcxStoragePolyfill();
    installAppApiPolyfill();
    installLogWatcherPolyfill();
    installDiscordPolyfill();
    installAssetBundleManagerPolyfill();
    installSpeechSynthesisPolyfill();
    installDocumentPolyfill();
    installHistoryPolyfill();
    installNarrowWindowPolyfill();
    if (globalThis.LINUX === undefined) {
        globalThis.LINUX = false;
    }
    if (globalThis.WINDOWS === undefined) {
        globalThis.WINDOWS = false;
    }
    if (globalThis.WEB === undefined) {
        globalThis.WEB = false;
    }
    if (globalThis.VERSION === undefined) {
        globalThis.VERSION = readVersion();
    }
    if (globalThis.NIGHTLY === undefined) {
        globalThis.NIGHTLY = false;
    }
    if (globalThis.HEADLESS === undefined) {
        globalThis.HEADLESS = true;
    }
}
