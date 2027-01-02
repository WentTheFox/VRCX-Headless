/**
 * The system notification that stays until dismissed, for the types picked in
 * the Persistent Notification Filters (Electron only).
 *
 * Fork-owned (VRCX-Headless).
 *
 * @param {object} noty
 * @param {object} deps
 * @param {boolean} deps.imageNotifications
 * @param {(noty: object) => Promise<string>} deps.notySaveImage
 * @param {(noty: object, message: string, image: string, persistent: boolean) => void} deps.displayDesktopToast
 */
export async function showPersistentNoty(noty, { imageNotifications, notySaveImage, displayDesktopToast }) {
    // old news replayed at start-up must not stay on screen
    if (noty.created_at < new Date(Date.now() - 60000).toJSON()) {
        return;
    }
    // the same message text playNoty builds
    let message = noty.title ? `${noty.title}, ${noty.message}` : noty.message || '';
    for (const key of ['inviteMessage', 'requestMessage', 'responseMessage']) {
        if (typeof noty.details?.[key] !== 'undefined') {
            message = `, ${noty.details[key]}`;
        }
    }
    const image = imageNotifications ? await notySaveImage(noty) : '';
    displayDesktopToast(noty, message, image, true);
}
