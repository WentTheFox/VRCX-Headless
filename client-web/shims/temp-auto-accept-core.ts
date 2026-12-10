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

export function createServerTempAutoAccept(rpc: TempAutoAcceptRpc) {
    const tempAutoAcceptEnabled = ref(false);
    const tempAutoAcceptUserIds = ref<string[]>([]);
    /** Only the reply to the latest request is applied: an older one would undo a newer change. */
    let latest = 0;

    function applyState(state: unknown) {
        const value = state as { enabled?: unknown; userIds?: unknown } | null;
        tempAutoAcceptUserIds.value = normaliseUserIds(value?.userIds);
        tempAutoAcceptEnabled.value = value?.enabled === true;
    }

    async function request(method: 'get' | 'setEnabled' | 'setUserIds', args: unknown[] = []) {
        const id = ++latest;
        try {
            const state = await rpc(method, args);
            if (id === latest) {
                applyState(state);
            }
        } catch (err) {
            console.error('Temporary auto-accept list: the server did not answer', err);
            if (id === latest && method !== 'get') {
                // Back to what the server holds, so the switch does not show a change that was not made.
                await restoreTempAutoAccept();
            }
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
        return request('setEnabled', [enabled === true]);
    }

    /** @param userIds Anything that is not a non-empty string is dropped */
    function setTempAutoAcceptUserIds(userIds: unknown): Promise<void> {
        tempAutoAcceptUserIds.value = normaliseUserIds(userIds);
        return request('setUserIds', [tempAutoAcceptUserIds.value]);
    }

    /** Loads the server's list into the refs; a failed load leaves them as they are. */
    function restoreTempAutoAccept(): Promise<void> {
        return request('get');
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
