/**
 * The server's VRChat API origin follows upstream's real `AppDebug`, as
 * `src/stores/auth.js` sets it for a login at a custom endpoint.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { vrchatApiOrigin } from '../src/vrchat-origin.ts';

describe('vrchatApiOrigin', () => {
    let restore: string | undefined;

    afterEach(() => {
        if (restore !== undefined) {
            (globalThis as any).$debug.endpointDomain = restore;
        }
    });

    it("follows upstream's AppDebug.endpointDomain", async () => {
        const { AppDebug } = await import('../../vrcx-patched/src/services/appConfig.js');
        restore = AppDebug.endpointDomain;

        expect(vrchatApiOrigin()).toBe('https://api.vrchat.cloud');

        AppDebug.endpointDomain = 'https://custom.invalid/api/1';
        expect(vrchatApiOrigin()).toBe('https://custom.invalid');

        AppDebug.endpointDomain = 'not a url';
        expect(vrchatApiOrigin()).toBeNull();

        AppDebug.endpointDomain = '';
        expect(vrchatApiOrigin()).toBe('https://api.vrchat.cloud');
    });
});
