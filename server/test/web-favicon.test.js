// @vitest-environment jsdom
/**
 * Tests the web favicon dot (client-web/shims/favicon.js) in the suite whose
 * coverage counts client-web/.
 * The behaviour itself is tested in
 * overlay/src/shared/utils/__tests__/trayDotFavicon.test.js (the vrcx/ suite,
 * which only measures vrcx/src/); this covers the icon lookup into vrcx/images.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { setFaviconDot } from '../../client-web/shims/favicon.js';

const href = () => document.querySelector('link[rel~="icon"]')?.getAttribute('href');

describe('web favicon dot (client-web coverage)', () => {
    beforeEach(() => {
        document.head.innerHTML = '';
    });

    it('loads the coloured dot icon from vrcx/images', async () => {
        await setFaviconDot('green');
        expect(href()).toContain('VRCX_notify_green');
    });

    it('falls back to the red notify icon for an unknown colour', async () => {
        await setFaviconDot('chartreuse');
        expect(href()).toContain('VRCX_notify');
        expect(href()).not.toContain('VRCX_notify_');
    });
});
