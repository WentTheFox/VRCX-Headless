import { afterEach, describe, expect, it } from 'vitest';

import { isServerAttached } from '../serverAttached.js';

describe('isServerAttached', () => {
    const saved = { WEB: globalThis.WEB, LINUX: globalThis.LINUX, agent: globalThis.vrcxDesktopAgent };

    afterEach(() => {
        globalThis.WEB = saved.WEB;
        globalThis.LINUX = saved.LINUX;
        globalThis.vrcxDesktopAgent = saved.agent;
    });

    function as({ web = false, linux = false, mode = undefined }) {
        globalThis.WEB = web;
        globalThis.LINUX = linux;
        globalThis.vrcxDesktopAgent = mode === undefined ? undefined : { mode };
    }

    it('is true in the browser client', () => {
        as({ web: true });
        expect(isServerAttached()).toBe(true);
    });

    it('is true in a desktop client in headless mode', () => {
        as({ linux: true, mode: 'headless' });
        expect(isServerAttached()).toBe(true);
    });

    it('is false in a desktop client in local mode', () => {
        as({ linux: true, mode: 'local' });
        expect(isServerAttached()).toBe(false);
    });

    it('is false on the server, where both build flags are false', () => {
        as({});
        expect(isServerAttached()).toBe(false);
    });
});
