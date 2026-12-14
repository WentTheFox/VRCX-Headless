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

    // data-mobile-view is the shell's own (MobileLayout.vue); the toaster's are vue-sonner's, checked below.
    const attributes = [...css.matchAll(/\[(data-[a-z-]+)='([^']+)'\]/g)]
        .filter(([, name]) => name !== 'data-mobile-view' && name !== 'data-y-position')
        .map(([, name, value]) => `${name}="${value}"`);

    it("places bottom toasts by vue-sonner's own attributes", () => {
        // mobile.css lifts '[data-sonner-toaster][data-y-position='bottom']' above the tab bar.
        expect(css).toContain("[data-sonner-toaster][data-y-position='bottom']");
        const sonner = readFileSync(path.join(SRC, '../node_modules/vue-sonner/lib/index.css'), 'utf8');
        expect(sonner).toContain("[data-sonner-toaster][data-y-position='bottom']");
    });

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

    it('finds the entity dialogs as the sheet styles expect them', () => {
        // mobile.css makes upstream's x-dialog a sheet, and stacks a fixed profile column ('flex-none w-77')
        // above the 'flex-1' tabs column that follows it.
        const container = read('components/dialogs/MainDialogContainer.vue');
        expect(container).toMatch(/case 'avatar':\s*return '[^']*\bx-dialog\b/);
        for (const dialog of [
            'UserDialog/UserDialog.vue',
            'WorldDialog/WorldDialog.vue',
            'AvatarDialog/AvatarDialog.vue',
            'GroupDialog/GroupDialog.vue'
        ]) {
            const source = read(`components/dialogs/${dialog}`);
            expect(source, dialog).toMatch(/class="[^"]*\bflex-row\b/);
            expect(source, dialog).toMatch(/class="flex-none w-77\b[^"]*"[\s\S]*?class="flex-1\b/);
        }
    });

    it("finds a table page's toolbar where the wrap rule expects it", () => {
        // mobile.css wraps the toolbar slot's content: '.data-table > .mb-2:first-child > div'.
        const layout = read('components/ui/data-table/DataTableLayout.vue');
        expect(layout).toMatch(/<template>\s*<div :class="\['flex flex-col min-w-0 data-table'/);
        expect(layout).toMatch(
            /<template>\s*<div[^>]*>\s*<div v-if="\$slots\.toolbar" class="mb-2">\s*<slot name="toolbar">/
        );
        expect(read('components/ui/toggle-group/ToggleGroup.vue')).toContain('data-slot="toggle-group"');
    });

    it('finds the page toolbars and the favourites split the stylesheet stacks', () => {
        // Page toolbars: the first row of an x-container page, or of its tabs (Search).
        expect(read('views/MyAvatars/MyAvatars.vue')).toMatch(
            /<div class="x-container grid[^"]*"[^>]*>\s*<div class="flex\b/
        );
        expect(read('views/Search/Search.vue')).toMatch(
            /<div class="x-container\b[^"]*">\s*<Tabs[\s\S]*?>\s*<div class="[^"]*\bflex\b/
        );
        const locations = read('views/FriendsLocations/FriendsLocations.vue');
        for (const name of [
            'friend-view x-container',
            'friend-view__toolbar',
            'friend-view__actions',
            'friend-view__search'
        ]) {
            expect(locations, name).toContain(name);
        }
        // The favourites pages: a horizontal split of two panels, the groups first.
        for (const page of ['FavoritesFriend.vue', 'FavoritesWorld.vue', 'FavoritesAvatar.vue']) {
            const source = read(`views/Favorites/${page}`);
            expect(source, page).toMatch(/<ResizablePanelGroup[^>]*class="[^"]*\bfavorites-splitter\b/);
            expect(source.match(/<ResizablePanel\b/g), page).toHaveLength(2);
        }
    });

    it('can step back through the entity dialog from the back gesture', () => {
        // backNavigation.js reads the dialog's depth from the crumbs, and steps back as the back crumb does.
        const ui = read('stores/ui.js');
        expect(ui).toContain('const dialogCrumbs = ref([]);');
        expect(ui).toMatch(/function jumpBackDialogCrumb\(\) \{[\s\S]*?closeMainDialog\(\)/);
        expect(ui).toMatch(/function closeMainDialog\(\) \{[\s\S]*?clearDialogCrumbs\(\);/);
        expect(ui).toMatch(/return \{[\s\S]*\bdialogCrumbs,[\s\S]*\bjumpBackDialogCrumb\b/);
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
