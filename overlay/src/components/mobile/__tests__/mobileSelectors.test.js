/**
 * The phone layout reaches upstream's layout only through attributes, ids and one keyboard shortcut, and a CSS
 * selector that stops matching fails silently: the layout breaks with every test still passing. This test reads
 * the phone stylesheet and the upstream files it depends on, and names what an upstream sync renamed or moved.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { SIDEBAR_KEYBOARD_SHORTCUT } from '../../ui/sidebar/utils';
import { MOBILE_MAX_WIDTH_PX } from '../constants';
import { OPEN_NAV_SHEET_SELECTOR } from '../navSheet';

const SRC = path.resolve(import.meta.dirname, '../../..');
const read = (relative) => readFileSync(path.join(SRC, relative), 'utf8');

const css = read('components/mobile/mobile.css');

/** Every upstream `.vue`, `.js` and `.css` file outside the phone layout and the tests. */
function upstreamSource() {
    const files = [];
    const walk = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name !== '__tests__' && full !== path.join(SRC, 'components', 'mobile')) {
                    walk(full);
                }
            } else if (/\.(vue|js|css)$/.test(entry.name)) {
                files.push(readFileSync(full, 'utf8'));
            }
        }
    };
    walk(SRC);
    return files.join('\n');
}

describe('the phone layout against upstream', () => {
    const source = upstreamSource();

    // data-mobile-view is the shell's own (MobileLayout.vue).
    const attributes = [...css.matchAll(/\[(data-[a-z-]+)='([^']+)'\]/g)]
        .filter(([, name]) => name !== 'data-mobile-view')
        .map(([, name, value]) => `${name}="${value}"`);

    it.each([...new Set(attributes)])('upstream still renders %s', (attribute) => {
        expect(source).toContain(attribute);
    });

    it('upstream still has the ids and classes the stylesheet targets', () => {
        expect(source).toContain('id="x-app"');
        // The menu sheet's "Collapse Menu" entry, hidden on a phone.
        expect(read('components/nav-menu/NavMenuFooter.vue')).toMatch(/ri-side-bar-line[\s\S]*collapse_menu/);
    });

    it("uses upstream's phone width", () => {
        expect(read('components/ui/sidebar/SidebarProvider.vue')).toContain(`(max-width: ${MOBILE_MAX_WIDTH_PX}px)`);
        const widths = [...css.matchAll(/@media \(max-width: (\d+)px\)/g)].map(([, width]) => Number(width));
        expect(widths.length).toBeGreaterThan(0);
        expect(new Set(widths)).toEqual(new Set([MOBILE_MAX_WIDTH_PX]));
    });

    it('can still open the menu sheet with its keyboard shortcut', () => {
        const provider = read('components/ui/sidebar/SidebarProvider.vue');
        expect(SIDEBAR_KEYBOARD_SHORTCUT).toBe('b');
        expect(provider).toMatch(/event\.key === SIDEBAR_KEYBOARD_SHORTCUT && \(event\.metaKey \|\| event\.ctrlKey\)/);
        expect(provider).toMatch(/isMobile\.value \? setOpenMobile/);
        // The open sheet is found by these attributes; reka's dialog content sets data-state.
        const sidebar = read('components/ui/sidebar/Sidebar.vue');
        for (const attribute of OPEN_NAV_SHEET_SELECTOR.match(/data-(slot|mobile)="[^"]+"/g)) {
            expect(sidebar).toContain(attribute);
        }
    });

    it('finds the friends panel last in the main layout', () => {
        // mobile.css shows the first panel as the page and the last as the friends panel.
        const layout = read('views/Layout/MainLayout.vue');
        const group = layout.slice(layout.indexOf('<ResizablePanelGroup'), layout.indexOf('</ResizablePanelGroup>'));
        const panels = [...group.matchAll(/<ResizablePanel\b/g)];
        expect(panels).toHaveLength(2);
        expect(group.indexOf('<RouterView')).toBeLessThan(panels[1].index);
        expect(group.indexOf('<Sidebar>')).toBeGreaterThan(panels[1].index);
        // The group is a direct child of SidebarInset, and the friends-panel button follows it there.
        expect(layout).toMatch(/<SidebarInset[^>]*>\s*<ResizablePanelGroup/);
        expect(read('components/ui/resizable/ResizablePanel.vue')).toContain('data-slot="resizable-panel"');
    });
});
