/**
 * Fork, web client only: on a phone the back gesture (Android's back, iOS Safari's edge swipe) closes the
 * entity dialog, or steps back through its breadcrumbs, instead of leaving the page underneath.
 *
 * Each level of the open dialog (upstream's `uiStore.dialogCrumbs`) gets a history entry of its own, at the same
 * address and with the router's own state, so popping one leaves the router where it is. Going back pops one,
 * and the dialog steps back one level.
 *
 * When the dialog closes some other way (Escape, the dimmed strip above it, a crumb, a link that navigates), its
 * entries are not taken back off: `history.go()` is asynchronous, and a navigation started from inside the
 * dialog would land first and be undone. They are left in place, and a back that lands on one goes on past
 * it, since it shows nothing new.
 *
 * It watches the stores from outside and patches nothing upstream.
 */

export const DIALOG_ENTRY_MARK = 'vrcxMobileDialog';

/**
 * @param {object} options
 * @param {() => number} options.depth The open dialog's levels: 0 when it is closed.
 * @param {() => void} options.stepBack Closes one level, as upstream's back crumb does.
 * @param {(onChange: (depth: number) => void) => () => void} options.watchDepth Calls back on each change.
 * @param {(onNavigate: () => void) => () => void} options.onRouteChange Calls back after each navigation that
 *   changes the address.
 * @param {Window} [options.win]
 * @returns {() => void} Removes the listeners.
 */
export function installDialogBackNavigation({ depth, stepBack, watchDepth, onRouteChange, win = window }) {
    const { history } = win;
    /**
     * The entries this module pushed above the page's own, oldest first: 'open' for a level of the dialog
     * that is still open, 'left' for one closed some other way.
     *
     * @type {('open' | 'left')[]}
     */
    const entries = [];
    const openCount = () => entries.filter((entry) => entry === 'open').length;

    const sync = (now) => {
        let open = openCount();
        for (; open < now; open++) {
            history.pushState({ ...history.state, [DIALOG_ENTRY_MARK]: true }, '');
            entries.push('open');
        }
        // Closed or stepped back in the dialog itself: the newest open levels' entries are left.
        for (let i = entries.length - 1; i >= 0 && open > now; i--) {
            if (entries[i] === 'open') {
                entries[i] = 'left';
                open--;
            }
        }
    };

    const onPopState = (event) => {
        const entry = entries.pop();
        if (entry === 'open') {
            stepBack();
            return;
        }
        // Off a left entry, or onto one below another page's: nothing changes on screen, so go on until the
        // back does what the person asked.
        if (entry === 'left' || (entry === undefined && event.state?.[DIALOG_ENTRY_MARK])) {
            history.back();
        }
    };

    win.addEventListener('popstate', onPopState);
    const stopWatching = watchDepth(sync);
    // Another page's entry is now on top: the dialog's entries below it are no longer this page's, and a
    // dialog still open gets new ones above it.
    const stopRouteWatch = onRouteChange(() => {
        entries.length = 0;
        sync(depth());
    });
    sync(depth());

    return () => {
        win.removeEventListener('popstate', onPopState);
        stopWatching();
        stopRouteWatch();
    };
}
