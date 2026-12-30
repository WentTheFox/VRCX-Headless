'use strict';
/**
 * Fork: desktop notifications that stay on screen until dismissed. Moved out
 * of `main.js` unchanged (AGENTS.md §2, invariant 7).
 */
const { Notification: ElectronNotification } = require('electron');

/** Kept referenced until closed, so several can be pending at once. */
const persistentNotifications = new Set();

/**
 * A notification that stays on screen until the user dismisses it
 * (`timeoutType: 'never'` on Windows/Linux, `urgency: 'critical'` for Linux
 * notification daemons that ignore the timeout hint). Unlike the regular
 * toast above, a newer notification never replaces it — each one is kept
 * referenced until closed, so several can be pending at once. Clicking one
 * brings the main window forward.
 *
 * @param {string} title
 * @param {string} body
 * @param {string} icon
 * @param {() => import('electron').BrowserWindow | undefined} getMainWindow
 */
function showPersistentNotification(title, body, icon, getMainWindow) {
    const notification = new ElectronNotification({
        title,
        body,
        icon,
        timeoutType: 'never',
        // the alarm is already sounding
        silent: true,
        urgency: 'critical'
    });
    notification.on('click', () => {
        const mainWindow = getMainWindow();
        if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
        }
    });
    notification.on('close', () => {
        notification.removeAllListeners();
        persistentNotifications.delete(notification);
    });
    persistentNotifications.add(notification);
    notification.show();
}

module.exports = { showPersistentNotification };
