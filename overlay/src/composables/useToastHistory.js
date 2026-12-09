// Fork-owned (VRCX-Headless): keeps every in-client toast for the lifetime of
// the page, shown in the Notification Center's "Toasts" tab. In memory only:
// a reload or client restart clears it.
//
// No call site is touched (CLAUDE.md invariant 1): vue-sonner keeps every
// toast of the page's lifetime in `toast.getHistory()`, and `useVueSonner()`
// subscribes to new and updated ones. A promise/loading toast is updated in
// place under the same id, so its entry ends up with the final text and type.

import { computed, effectScope, ref, watch } from 'vue';
import { toast, useVueSonner } from 'vue-sonner';

const MAX_ENTRIES = 500;

/**
 * @typedef {object} ToastHistoryEntry
 * @property {string | number} id
 * @property {string} type
 * @property {string} title
 * @property {string} description
 * @property {number} createdAt
 */

/** @type {import('vue').Ref<ToastHistoryEntry[]>} */
const entries = ref([]);
const seenAt = ref(0);
let started = false;

/**
 * Toast titles and descriptions may be strings, functions returning a
 * string, or components; only text is kept.
 *
 * @param {unknown} value
 * @returns {string}
 */
function textOf(value) {
    if (typeof value === 'string') return value;
    if (typeof value === 'number') return String(value);
    if (typeof value === 'function' && value.length === 0) {
        try {
            const result = value();
            return typeof result === 'string' ? result : '';
        } catch {
            return '';
        }
    }
    return '';
}

/**
 * @param {any} item A vue-sonner toast, or a dismiss notice
 */
function upsert(item) {
    if (!item || item.dismiss || item.id === undefined || item.id === null) return;
    const title = textOf(item.title);
    const description = textOf(item.description);
    if (!title && !description) return;
    const type = typeof item.type === 'string' ? item.type : 'default';

    const list = entries.value;
    const index = list.findIndex((e) => e.id === item.id);
    if (index !== -1) {
        const existing = list[index];
        if (existing.title !== title || existing.description !== description || existing.type !== type) {
            list.splice(index, 1, { ...existing, title, description, type });
        }
        return;
    }
    list.unshift({ id: item.id, type, title, description, createdAt: Date.now() });
    if (list.length > MAX_ENTRIES) list.length = MAX_ENTRIES;
}

/**
 * Starts recording toasts. Safe to call more than once. Toasts shown before
 * the first call (e.g. on the login screen) are picked up from vue-sonner's
 * own history, stamped with the time of this call.
 */
export function startToastHistory() {
    if (started) return;
    started = true;

    for (const item of toast.getHistory()) upsert(item);

    effectScope(true).run(() => {
        const { activeToasts } = useVueSonner();
        watch(activeToasts, (list) => {
            for (const item of list) upsert(item);
        });
    });
}

export function useToastHistory() {
    startToastHistory();

    const unseenCount = computed(() => entries.value.filter((e) => e.createdAt > seenAt.value).length);

    function markSeen() {
        const latest = entries.value[0]?.createdAt ?? 0;
        if (latest > seenAt.value) seenAt.value = latest;
    }

    function clear() {
        entries.value = [];
    }

    return { entries, unseenCount, markSeen, clear };
}
