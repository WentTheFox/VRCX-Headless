import { toast } from 'vue-sonner';

import { i18n } from '../../plugins/i18n';

/**
 * Fork-owned. A setting the fork's Settings controls show as changed at once,
 * before the write reaches the server. When the write fails or the server
 * refuses it, the control would keep showing a value nobody stored, so the
 * stored value is read back and shown instead, unless the person has made a
 * newer edit meanwhile, whose own write decides what is shown. Writes are sent
 * one at a time in edit order, so the last edit is the one stored. Either way the
 * person is told the change was not saved, and also when the stored value
 * could not be read back, since the control may then show an unsaved value.
 *
 * @template T
 * @param {{
 *     name: string;
 *     show: (value: T) => void;
 *     write: (value: T) => Promise<unknown>;
 *     readStored: () => Promise<T>;
 * }} setting
 * @returns {(value: T) => Promise<void>} Shows and writes a value; settles once the write, or the read-back, has
 *   finished, and never rejects
 */
export function createOptimisticSetting({ name, show, write, readStored }) {
    const t = i18n.global.t;
    let edits = 0;
    // One write at a time, in edit order: sent together, an earlier edit could be stored after a later one. With
    // none in flight a write is sent at once.
    let writes = Promise.resolve();
    let inFlight = 0;
    const send = async (value) => write(value);
    return async (value) => {
        const edit = ++edits;
        show(value);
        const written = inFlight === 0 ? send(value) : writes.then(() => send(value));
        inFlight++;
        writes = written.then(
            () => {
                inFlight--;
            },
            () => {
                inFlight--;
            }
        );
        let failure;
        try {
            await written;
            return;
        } catch (err) {
            failure = err;
            console.error(`Could not save ${name}; showing the stored value again`, err);
        }
        const message = failure instanceof Error ? failure.message : String(failure);
        let stored;
        try {
            stored = await readStored();
        } catch (err) {
            console.error(`Could not read ${name} back after a failed save`, err);
            toast.error(t('message.settings.save_failed_unread', { name, message }));
            return;
        }
        toast.error(t('message.settings.save_failed', { name, message }));
        if (edit === edits) {
            show(stored);
        }
    };
}
