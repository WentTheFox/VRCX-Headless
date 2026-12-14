/**
 * A fork setting shown as changed before the server stores it: a write that
 * fails or is refused must show the stored value again, tell the person, and
 * never overwrite a newer edit made while the failed one was in flight.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('vue-sonner', () => ({ toast: { error: mocks.toastError } }));
vi.mock('../../../plugins/i18n', () => ({
    i18n: { global: { t: (key, params) => `${key} ${JSON.stringify(params)}` } }
}));

import { createOptimisticSetting } from '../optimisticSetting';

/** A promise and the functions that settle it. */
function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** A setting whose writes and read-backs the test settles by hand. */
function setting() {
    const writes = [];
    const reads = [];
    const shown = [];
    const save = createOptimisticSetting({
        name: 'the test setting',
        show: (value) => shown.push(value),
        write: () => {
            const write = deferred();
            writes.push(write);
            return write.promise;
        },
        readStored: () => {
            const read = deferred();
            reads.push(read);
            return read.promise;
        }
    });
    return { save, writes, reads, shown, current: () => shown.at(-1) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('an optimistic setting', () => {
    beforeEach(() => {
        mocks.toastError.mockClear();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    // Passing proves a failed write shows the stored value again and tells the person why.
    test('shows the stored value and says so when a write fails', async () => {
        const { save, writes, reads, current } = setting();
        const saving = save(24);
        expect(current()).toBe(24);
        writes[0].reject(new Error('refused'));
        await settle();
        reads[0].resolve(6);
        await saving;
        expect(current()).toBe(6);
        expect(mocks.toastError).toHaveBeenCalledOnce();
        expect(mocks.toastError.mock.calls[0][0]).toContain('message.settings.save_failed ');
        expect(mocks.toastError.mock.calls[0][0]).toContain('refused');
    });

    // When the server cannot be reached the read-back fails too, and the control keeps a value nobody stored.
    // Passing proves the person is told that what is shown may not be saved.
    test('says what is shown may not be saved when the read-back fails too', async () => {
        const { save, writes, reads, current } = setting();
        const saving = save(24);
        writes[0].reject(new Error('offline'));
        await settle();
        reads[0].reject(new Error('offline'));
        await saving;
        expect(current()).toBe(24);
        expect(mocks.toastError).toHaveBeenCalledOnce();
        expect(mocks.toastError.mock.calls[0][0]).toContain('message.settings.save_failed_unread');
    });

    // The earlier edit fails while a newer one is still being written; the stored value read back is still the
    // old one. Passing proves the newer edit stays on screen, whether it was made before the failure or while the
    // read-back ran.
    test.each([
        ['before the earlier write fails', 'beforeFailure'],
        ['while the read-back runs', 'duringRead']
    ])('keeps a newer edit made %s', async (_when, when) => {
        const { save, writes, reads, current } = setting();
        const first = save(24);
        let second;
        if (when === 'beforeFailure') {
            second = save(48);
        }
        writes[0].reject(new Error('refused'));
        await settle();
        if (when === 'duringRead') {
            second = save(48);
        }
        reads[0].resolve(6);
        await first;
        expect(current()).toBe(48);
        writes[1].resolve();
        await second;
        expect(current()).toBe(48);
    });

    // Two quick edits sent together could be stored in either order. Passing proves the second is sent only once the
    // first has finished, so the value stored is the last one shown.
    test('writes one edit at a time, in the order they were made', async () => {
        const { save, writes, current } = setting();
        const first = save(72);
        const second = save(1);
        expect(current()).toBe(1);
        await settle();
        expect(writes).toHaveLength(1);
        writes[0].resolve();
        await first;
        await settle();
        expect(writes).toHaveLength(2);
        writes[1].resolve();
        await second;
        expect(current()).toBe(1);
    });

    // Passing proves a write that is stored changes nothing more and raises no message.
    test('keeps a stored value and says nothing', async () => {
        const { save, writes, reads, current } = setting();
        const saving = save(24);
        writes[0].resolve();
        await saving;
        expect(current()).toBe(24);
        expect(reads).toHaveLength(0);
        expect(mocks.toastError).not.toHaveBeenCalled();
    });
});
