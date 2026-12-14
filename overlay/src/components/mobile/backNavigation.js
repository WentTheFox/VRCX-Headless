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
 * Entries kept above the page's own at most. Each dialog closed some other way leaves its entries behind, and
 * leaving the page then takes one back per entry (browsers also throttle rapid history calls), so past this the
 * dialog opens without new entries and the back gesture simply leaves the page.
 */
export const MAX_DIALOG_ENTRIES = 24;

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
     * that is still open, 'left' for one closed some other way. Entry `i` is at position `i + 1`; its history
     * state carries that position, so a popstate says which entry the browser landed on, whichever way it moved
     * (back, forward, `history.go(n)`, or the router rolling back a navigation).
     *
     * @type {('open' | 'left')[]}
     */
    const entries = [];
    /** The position the browser is at: 0 is the page's own entry. */
    let position = 0;
    const openCount = () => entries.filter((entry) => entry === 'open').length;

    const push = () => {
        // Back, then open again: the browser has dropped the entries ahead, so they are forgotten here too.
        entries.length = position;
        if (entries.length >= MAX_DIALOG_ENTRIES) {
            return false;
        }
        try {
            history.pushState({ ...history.state, [DIALOG_ENTRY_MARK]: entries.length + 1 }, '');
        } catch {
            // Browsers throttle history calls and may throw: the dialog still works, its back gesture leaves the page.
            return false;
        }
        entries.push('open');
        position = entries.length;
        return true;
    };

    const sync = (now) => {
        let open = openCount();
        for (; open < now; open++) {
            if (!push()) {
                break;
            }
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
        const mark = event.state?.[DIALOG_ENTRY_MARK];
        const landed = typeof mark === 'number' && mark >= 1 && mark <= entries.length ? mark : null;
        if (landed === null && mark !== undefined) {
            // An entry of another page's dialog, below this page's own: nothing here to close, so go on until the
            // back does what the person asked.
            entries.length = 0;
            position = 0;
            history.back();
            return;
        }
        const target = landed ?? 0;
        if (target < position) {
            // Back: every open level passed is closed, normally the one.
            let closed = false;
            for (let i = position; i > target; i--) {
                if (entries[i - 1] === 'open') {
                    entries[i - 1] = 'left';
                    closed = true;
                    stepBack();
                }
            }
            position = target;
            // Nothing on screen changed (only entries of levels closed another way were passed): go on until the
            // back does something, a level closing or the page being left.
            if (!closed) {
                history.back();
            }
            return;
        }
        if (target > position) {
            // Forward: past an entry that shows nothing new, go on while there is another.
            position = target;
            if (entries[target - 1] === 'left' && target < entries.length) {
                history.forward();
            }
        }
    };

    win.addEventListener('popstate', onPopState);
    const stopWatching = watchDepth(sync);
    // Another page's entry is now on top: the dialog's entries below it are no longer this page's, and a
    // dialog still open gets new ones above it.
    const stopRouteWatch = onRouteChange(() => {
        entries.length = 0;
        position = 0;
        sync(depth());
    });
    sync(depth());

    return () => {
        win.removeEventListener('popstate', onPopState);
        stopWatching();
        stopRouteWatch();
    };
}
