import { describe, expect, it } from 'vitest';

import { DIALOG_ENTRY_MARK, installDialogBackNavigation } from '../backNavigation';

/**
 * A history that behaves as a browser's: pushState drops what is ahead, back() moves one entry down and
 * dispatches popstate later (as browsers do, asynchronously), and a page at an address is one entry.
 */
function fakeBrowser() {
    const listeners = new Set();
    const stack = [{ state: { position: 0 } }];
    let index = 0;
    const pending = [];
    const history = {
        get state() {
            return stack[index].state;
        },
        get length() {
            return stack.length;
        },
        pushState(state) {
            stack.splice(index + 1);
            stack.push({ state });
            index++;
        },
        back() {
            pending.push(() => {
                if (index > 0) {
                    index--;
                    for (const listener of [...listeners]) {
                        listener({ state: stack[index].state });
                    }
                }
            });
        }
    };
    const win = {
        history,
        addEventListener: (type, listener) => type === 'popstate' && listeners.add(listener),
        removeEventListener: (type, listener) => type === 'popstate' && listeners.delete(listener)
    };
    return {
        win,
        history,
        /** The person's back gesture, and everything it sets off, to the end. */
        pressBack() {
            history.back();
            while (pending.length) {
                pending.shift()();
            }
        },
        /** The router navigating to another page. */
        navigate(position) {
            history.pushState({ position });
        },
        get index() {
            return index;
        },
        get current() {
            return stack[index].state;
        }
    };
}

/** The dialog's crumbs, as upstream's ui store keeps them, with the hooks the module is given. */
function fakeDialog(browser) {
    const crumbs = [];
    const depthWatchers = new Set();
    const routeWatchers = new Set();
    const changed = () => depthWatchers.forEach((watcher) => watcher(crumbs.length));
    const dialog = {
        crumbs,
        open(id) {
            crumbs.push(id);
            changed();
        },
        stepBack() {
            crumbs.pop();
            changed();
        },
        close() {
            crumbs.length = 0;
            changed();
        },
        navigate(position) {
            browser.navigate(position);
            routeWatchers.forEach((watcher) => watcher());
        }
    };
    const remove = installDialogBackNavigation({
        depth: () => crumbs.length,
        stepBack: () => dialog.stepBack(),
        watchDepth: (onChange) => {
            depthWatchers.add(onChange);
            return () => depthWatchers.delete(onChange);
        },
        onRouteChange: (onNavigate) => {
            routeWatchers.add(onNavigate);
            return () => routeWatchers.delete(onNavigate);
        },
        win: browser.win
    });
    return { dialog, remove };
}

describe('the back gesture on a phone', () => {
    it('steps back through the dialog a level at a time, then leaves the page', () => {
        const browser = fakeBrowser();
        browser.navigate(1);
        const { dialog } = fakeDialog(browser);

        dialog.open('usr_a');
        dialog.open('wrld_b');
        expect(browser.current).toMatchObject({ position: 1, [DIALOG_ENTRY_MARK]: true });

        browser.pressBack();
        expect(dialog.crumbs).toEqual(['usr_a']);
        browser.pressBack();
        expect(dialog.crumbs).toEqual([]);
        expect(browser.current).toEqual({ position: 1 });

        browser.pressBack();
        expect(browser.current).toEqual({ position: 0 });
    });

    it('takes one back to leave the page after the dialog was closed another way', () => {
        const browser = fakeBrowser();
        browser.navigate(1);
        const { dialog } = fakeDialog(browser);

        dialog.open('usr_a');
        dialog.open('wrld_b');
        dialog.close();
        browser.pressBack();
        expect(browser.current).toEqual({ position: 0 });
    });

    it('closes a dialog reopened over the entries of one closed another way', () => {
        const browser = fakeBrowser();
        browser.navigate(1);
        const { dialog } = fakeDialog(browser);

        dialog.open('usr_a');
        dialog.open('wrld_b');
        dialog.stepBack(); // its own back crumb
        dialog.open('avtr_c');
        expect(dialog.crumbs).toEqual(['usr_a', 'avtr_c']);

        browser.pressBack();
        expect(dialog.crumbs).toEqual(['usr_a']);
        browser.pressBack();
        expect(dialog.crumbs).toEqual([]);
        browser.pressBack();
        expect(browser.current).toEqual({ position: 0 });
    });

    it('keeps a navigation made from inside the dialog, and passes over its entries on the way back', () => {
        const browser = fakeBrowser();
        browser.navigate(1);
        const { dialog } = fakeDialog(browser);

        dialog.open('usr_a');
        dialog.close();
        dialog.navigate(2);
        expect(browser.current).toEqual({ position: 2 });

        browser.pressBack();
        expect(browser.current).toEqual({ position: 1 });
    });

    it('gives a dialog left open across a navigation entries above the new page', () => {
        const browser = fakeBrowser();
        browser.navigate(1);
        const { dialog } = fakeDialog(browser);

        dialog.open('usr_a');
        dialog.navigate(2);
        expect(browser.current).toMatchObject({ position: 2, [DIALOG_ENTRY_MARK]: true });

        browser.pressBack();
        expect(dialog.crumbs).toEqual([]);
        expect(browser.current).toEqual({ position: 2 });
    });

    it('stops listening when removed', () => {
        const browser = fakeBrowser();
        const { dialog, remove } = fakeDialog(browser);
        remove();
        dialog.open('usr_a');
        expect(browser.history.length).toBe(1);
    });
});
