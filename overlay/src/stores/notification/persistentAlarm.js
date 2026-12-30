/**
 * The system notification that goes with a repeating Notification Alarm: it
 * stays until dismissed (Electron only).
 *
 * Fork-owned (VRCX-Headless).
 *
 * @param {object} noty
 * @param {object} deps
 * @param {boolean} deps.imageNotifications
 * @param {(noty: object) => Promise<string>} deps.notySaveImage
 * @param {(noty: object, message: string, image: string, persistent: boolean) => void} deps.displayDesktopToast
 */
export async function showPersistentAlarm(noty, { imageNotifications, notySaveImage, displayDesktopToast }) {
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
