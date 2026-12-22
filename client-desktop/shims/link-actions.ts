/**
 * The desktop client's link actions: the web client's
 * (`client-web/shims/link-actions.ts`), with the desktop's own answers to
 * a protocol mismatch and an ended session, and the resync's desktop form
 * while its game is running.
 */
import { toast } from 'vue-sonner';

import type { LinkActions, LinkState } from '../../shared/link/actions.ts';
import type { PipelineStandIn } from '../../shared/link/stand-in.ts';
import type { ProtocolCloseReasonType } from '../../shared/protocol/messages.ts';
import { buildWebLinkActions } from '../../client-web/shims/link-actions.ts';
import { clientId } from './agent-rpc.ts';
import { rowRouter } from './database.ts';
import { serverTempAutoAccept } from './temp-auto-accept.ts';

const MISMATCH_TOAST_ID = 'vrcx-sync-version-mismatch';

/**
 * An older app updates through the fork updater, which installs the
 * server's release. A newer one cannot: the server has no release that old
 * to offer, so the user installs the matching version by hand. So does an
 * older one the updater cannot update (an unpacked or development run) or
 * whose update did not start: the link stays stopped, so the message stays
 * on screen.
 */
export async function onDesktopProtocolMismatch(reason: ProtocolCloseReasonType | null) {
    const server = reason?.serverVersion ? ` (${reason.serverVersion})` : '';
    if (reason?.client === 'older') {
        const { useVRCXUpdaterStore } = await import('../../vrcx-patched/src/stores/vrcxUpdater.js');
        const updater = useVRCXUpdaterStore();
        // The store reads both when it is created, without waiting: a mismatch at start-up can come first, and the
        // check would then return without a word.
        if (!updater.appVersion && typeof AppApi !== 'undefined') {
            updater.appVersion = await AppApi.GetVersion();
        }
        const canSelfUpdate = await window.electron?.getCanSelfUpdate?.();
        if (typeof canSelfUpdate === 'boolean') {
            updater.canSelfUpdate = canSelfUpdate;
        }
        await updater.checkForForkUpdate({ force: true });
        if (updater.forkUpdateStatus !== 'installing') {
            toast.error(
                `This app is older than the VRCX server${server} and could not update itself: install the matching version.`,
                { id: MISMATCH_TOAST_ID, duration: Infinity }
            );
        }
        return;
    }
    toast.error(
        reason?.client === 'newer'
            ? `This app is newer than the VRCX server${server}: install the matching version by hand.`
            : 'This app and the VRCX server speak different versions; install the matching version.',
        { id: MISMATCH_TOAST_ID, duration: Infinity }
    );
}

/** As logging out of the server does: the setup page opens on its sign-in form. */
export async function onDesktopSessionEnded() {
    const agent = window.vrcxDesktopAgent;
    const status = await agent.getServerStatus();
    if (status?.url) {
        await agent.logoutServer(status.url);
    }
}

export function buildDesktopLinkActions({
    standIn,
    onStateChange
}: {
    standIn: PipelineStandIn;
    onStateChange?: (state: LinkState) => void;
}): LinkActions {
    return buildWebLinkActions({
        standIn,
        onStateChange,
        clientId,
        rowRouter,
        tempAutoAccept: serverTempAutoAccept,
        // The resync's desktop form keeps the instance state a running game's log built.
        isGameRunning: async () => {
            const { useGameStore } = await import('../../vrcx-patched/src/stores/game.js');
            return Boolean(useGameStore().isGameRunning);
        },
        onProtocolMismatch: (reason) => {
            void onDesktopProtocolMismatch(reason).catch((err) =>
                console.error('Version mismatch handling failed:', err)
            );
        },
        onSessionEnded: () => {
            void onDesktopSessionEnded().catch((err) => console.error('Could not return to sign-in:', err));
        }
    });
}
