/**
 * Preload for the headless state host process (`--import`): the desktop
 * build's compile-time globals, the browser globals the store graph expects,
 * and the resolve hook with the state host's alias set. Modelled on
 * `server/test/harness/headless-client/register.mts`; this one is production
 * code, so it lives with the agent rather than in the test harness.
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
} from '../../server/src/globals.ts';

Object.assign(globalThis, {
    WEB: false,
    LINUX: true,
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

const windowEvents = new EventTarget();
for (const method of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    (globalThis as any).window[method] = windowEvents[method].bind(windowEvents);
}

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
    };
}

register('../../server/hooks.mts', import.meta.url, {
    data: { aliasModule: new URL('./aliases.ts', import.meta.url).href }
});
