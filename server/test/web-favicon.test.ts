// @vitest-environment jsdom
/**
 * Tests the web favicon dot (client-web/shims/favicon.ts) in the suite whose
 * coverage counts client-web/.
 * The behaviour itself is tested in
 * overlay/src/shared/utils/__tests__/trayDotFavicon.test.js (the vrcx-patched/ suite,
 * which only measures vrcx-patched/src/); this covers the icon lookup into vrcx-patched/images.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { setFaviconDot } from '../../client-web/shims/favicon.ts';

const href = () => document.querySelector('link[rel~="icon"]')?.getAttribute('href');

describe('web favicon dot (client-web coverage)', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
    });

    it('loads the coloured dot icon from vrcx-patched/images', async () => {
        await setFaviconDot('green');
        expect(href()).toContain('VRCX_notify_green');
    });

    it('falls back to the red notify icon for an unknown colour', async () => {
        await setFaviconDot('chartreuse');
        expect(href()).toContain('VRCX_notify');
        expect(href()).not.toContain('VRCX_notify_');
    });
});
