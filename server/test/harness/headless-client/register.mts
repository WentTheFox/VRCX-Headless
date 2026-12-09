/**
 * Preload for the headless client process (`--import`): the build flags a
 * client is compiled with, the browser globals a page has, and the resolve
 * hook with the client's alias set. Unlike the server's preload
 * (`server/register-hooks.mts`) it installs no `AppApi`, agent or pipeline
 * proxies: the client shims install their own globals, as in a browser.
 */
import { register } from 'node:module';

import {
    installCloseEventPolyfill,
    installDocumentPolyfill,
    installHistoryPolyfill,
    installMatchMediaPolyfill,
    installNarrowWindowPolyfill,
    installSpeechSynthesisPolyfill,
    installUnhandledRejectionReporting,
    readVersion
} from '../../../src/globals.ts';

const desktop = process.env.VRCX_HEADLESS_CLIENT === 'desktop';

Object.assign(globalThis, {
    WEB: !desktop,
    LINUX: desktop,
    WINDOWS: false,
    NIGHTLY: false,
    VERSION: readVersion()
});

installUnhandledRejectionReporting();
installCloseEventPolyfill();
installMatchMediaPolyfill();
installSpeechSynthesisPolyfill();
installDocumentPolyfill();
installHistoryPolyfill();
installNarrowWindowPolyfill();

// A page's window is an event target ('online', 'beforeunload', ...).
const windowEvents = new EventTarget();
for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    (globalThis as any).window[method] = windowEvents[method].bind(windowEvents);
}

// A page's storage; one page load, so memory is enough.
if (globalThis.localStorage === undefined) {
    const items = new Map<string, string>();
    globalThis.localStorage = {
        get length() {
            return items.size;
        },
        key: (index: number) => [...items.keys()][index] ?? null,
        getItem: (key: string) => items.get(String(key)) ?? null,
        setItem: (key: string, value: string) => void items.set(String(key), String(value)),
        removeItem: (key: string) => void items.delete(String(key)),
        clear: () => items.clear()
    } as Storage;
}

register('../../../hooks.mts', import.meta.url, {
    data: { aliasModule: new URL('../client-aliases.ts', import.meta.url).href }
});
