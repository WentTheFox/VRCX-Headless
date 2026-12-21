/**
 * Wires the Current Instance snapshot (`src/stores/currentInstance.js`) to
 * settings sync: loads the stored snapshot and applies another client's
 * writes live, so no "reload to apply" toast appears for it. The server is
 * the snapshot's only publisher: a client never builds or writes it, and
 * shows the server's even on a desktop with the game running, whose own
 * state may not be the instance the server follows. Shared by the web and desktop clients, called from
 * each one's `update-loop` shim (the store that is created at boot on both).
 */
import { CURRENT_INSTANCE_KEY, useCurrentInstanceStore } from '../../vrcx-patched/src/stores/currentInstance.js';
import { registerLiveSetting } from './config-sync.ts';

let installed = false;

export function installCurrentInstanceSync() {
    if (installed) {
        return;
    }
    installed = true;
    const store = useCurrentInstanceStore();
    store.setPublisher(false);
    registerLiveSetting(CURRENT_INSTANCE_KEY, (_key, value, removed) => {
        store.applyRemote(removed ? null : value);
    });
    store.load().catch((err) => console.error('Failed to load the current instance snapshot', err));
}
