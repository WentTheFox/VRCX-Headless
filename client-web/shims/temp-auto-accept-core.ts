/**
 * The temporary auto-accept list as a client sees it once a VRCX server
 * holds it: the exports of the fork's module
 * (`src/shared/utils/tempAutoAccept.js`), backed by the server's
 * `tempAutoAccept` RPC target instead of this app's own storage.
 *
 * The server answers invite requests, so its list is the one that counts.
 * The refs mirror it: loaded when the link connects and again on
 * `changed: tempAutoAccept`; each setter changes the refs at once, then
 * applies the server's reply. Shared by the web client and the desktop's
 * headless mode, each with its own RPC.
 */
import { ref } from 'vue';

export type TempAutoAcceptRpc = (method: 'get' | 'setEnabled' | 'setUserIds', args?: unknown[]) => Promise<any>;

function normaliseUserIds(value: unknown): string[] {
    return Array.isArray(value)
        ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
        : [];
}

function readState(state: unknown): { enabled: boolean; userIds: string[] } {
    const value = state as { enabled?: unknown; userIds?: unknown } | null;
    return { enabled: value?.enabled === true, userIds: normaliseUserIds(value?.userIds) };
}

export function createServerTempAutoAccept(rpc: TempAutoAcceptRpc) {
    const tempAutoAcceptEnabled = ref(false);
    const tempAutoAcceptUserIds = ref<string[]>([]);
    /** What the server last said it holds. */
    let confirmed: { enabled: boolean; userIds: string[] } = { enabled: false, userIds: [] };
    /**
     * Writes go one at a time, in the order they were made: sent together, a retried enable could reach the server
     * after a later disable. A load waits for them, so its reply never undoes a write still in flight.
     */
    let writeTail: Promise<unknown> = Promise.resolve();
    let pendingWrites = 0;
    /** Counts writes started, so a load that began before one does not overwrite its optimistic edit. */
    let writesStarted = 0;

    function show(state: { enabled: boolean; userIds: string[] }) {
        tempAutoAcceptUserIds.value = [...state.userIds];
        tempAutoAcceptEnabled.value = state.enabled;
    }

    async function write(method: 'setEnabled' | 'setUserIds', args: unknown[]) {
        pendingWrites++;
        writesStarted++;
        const sent = writeTail.then(() => rpc(method, args));
        writeTail = sent.catch(() => {});
        let failed = false;
        try {
            confirmed = readState(await sent);
        } catch (err) {
            failed = true;
            console.error('Temporary auto-accept list: the server did not answer', err);
        } finally {
            pendingWrites--;
        }
        // A later write still queued decides what is shown; the last one shows what the server holds.
        if (pendingWrites > 0) {
            return;
        }
        // After a failure, the last state the server confirmed rather than a change it may not have made; then a
        // fresh load, in case the write did reach it.
        show(confirmed);
        if (failed) {
            await restoreTempAutoAccept();
        }
    }

    /** @returns Whether a request from this user should be auto-accepted */
    function isTempAutoAcceptSender(userId: unknown): boolean {
        return (
            tempAutoAcceptEnabled.value && typeof userId === 'string' && tempAutoAcceptUserIds.value.includes(userId)
        );
    }

    function setTempAutoAcceptEnabled(enabled: unknown): Promise<void> {
        tempAutoAcceptEnabled.value = enabled === true;
        return write('setEnabled', [enabled === true]);
    }

    /** @param userIds Anything that is not a non-empty string is dropped */
    function setTempAutoAcceptUserIds(userIds: unknown): Promise<void> {
        tempAutoAcceptUserIds.value = normaliseUserIds(userIds);
        return write('setUserIds', [tempAutoAcceptUserIds.value]);
    }

    /**
     * Loads the server's list into the refs, after any write in flight; a failed load leaves them as they are, and so
     * does a reply that a write started meanwhile would undo.
     */
    async function restoreTempAutoAccept(): Promise<void> {
        let tail: Promise<unknown>;
        do {
            tail = writeTail;
            // oxlint-disable-next-line eslint/no-await-in-loop -- until no write is left in flight
            await tail;
        } while (tail !== writeTail);
        const startedBefore = writesStarted;
        try {
            const state = readState(await rpc('get', []));
            confirmed = state;
            if (writesStarted === startedBefore && pendingWrites === 0) {
                show(state);
            }
        } catch (err) {
            console.error('Temporary auto-accept list: the server did not answer', err);
        }
    }

    return {
        tempAutoAcceptEnabled,
        tempAutoAcceptUserIds,
        isTempAutoAcceptSender,
        setTempAutoAcceptEnabled,
        setTempAutoAcceptUserIds,
        restoreTempAutoAccept
    };
}

export type ServerTempAutoAccept = ReturnType<typeof createServerTempAutoAccept>;
