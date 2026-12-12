/**
 * Fork, web client only: opens and closes upstream's nav menu where it is an off-canvas sheet (phone width).
 *
 * Its open state lives in upstream's `SidebarProvider`, inside `MainLayout.vue`, and is not reachable from
 * outside it. Upstream renders no `SidebarTrigger`; the only way it opens is its keyboard shortcut, Ctrl+B,
 * which `SidebarProvider` handles on `window` and which toggles the sheet at phone width. So the phone shell
 * presses that shortcut rather than patching the layout. `__tests__/mobileSelectors.test.js` fails if upstream
 * changes the shortcut or the sheet's attributes.
 */
import { SIDEBAR_KEYBOARD_SHORTCUT } from '../ui/sidebar/utils';

/** The open sheet: upstream's `Sidebar.vue` marks its phone sheet `data-mobile="true"`. */
export const OPEN_NAV_SHEET_SELECTOR = '[data-slot="sidebar"][data-mobile="true"][data-state="open"]';

export function isNavSheetOpen(root = document) {
    return root.querySelector(OPEN_NAV_SHEET_SELECTOR) !== null;
}

function toggleNavSheet(target = window) {
    target.dispatchEvent(
        new KeyboardEvent('keydown', { key: SIDEBAR_KEYBOARD_SHORTCUT, ctrlKey: true, bubbles: true, cancelable: true })
    );
}

export function openNavSheet(root = document, target = window) {
    if (!isNavSheetOpen(root)) {
        toggleNavSheet(target);
    }
}

export function closeNavSheet(root = document, target = window) {
    if (isNavSheetOpen(root)) {
        toggleNavSheet(target);
    }
}
