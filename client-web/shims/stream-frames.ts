/**
 * Synthetic frames the server adds to `/api/stream` next to the relayed VRChat
 * pipeline events. They are not pipeline events: `handlePipeline`
 * (`src/services/websocket.js`) logs each as an error ("missing content" /
 * "Unknown pipeline type"), so a client applies them itself and keeps them
 * from `.onmessage`.
 *
 * The web client (`client-web/bootstrap.ts`) and the desktop client
 * (`client-desktop/shims/pipeline-relay.ts`) read the same stream through
 * different transports, so both go through this one module. A new frame type
 * is added here once, and `server/test/stream-frames.test.ts` fails if the
 * server emits a type this list does not claim.
 */
import { CONFIG_CHANGED_TYPE, handleConfigFrame } from './config-sync.ts';

export const GROUP_INSTANCES_TYPE = 'vrcx-headless-group-instances';

const handlers: Record<string, (frame: any) => void> = {
    [CONFIG_CHANGED_TYPE]: (frame) => handleConfigFrame(frame),
    [GROUP_INSTANCES_TYPE]: (frame) => {
        let payload;
        try {
            payload = JSON.parse(frame.content);
        } catch {
            return;
        }
        void applyGroupInstances(payload).catch((err) => {
            console.error('Could not apply the group instances frame:', err);
        });
    }
};

async function applyGroupInstances(payload) {
    const { handleGroupUserInstances } = await import('../../vrcx/src/coordinators/groupCoordinator.js');
    handleGroupUserInstances({ json: payload });
}

export const INTERNAL_FRAME_TYPES = Object.keys(handlers);

/**
 * @param raw A raw stream message
 * @returns Whether it is one of the synthetic frames above
 */
export function isInternalFrame(raw: unknown): boolean {
    return typeof raw === 'string' && INTERNAL_FRAME_TYPES.some((type) => raw.includes(`"${type}"`));
}

/**
 * @param raw A raw stream message
 * @returns Whether it was a synthetic frame (and has been applied)
 */
export function tapInternalFrame(raw: unknown): boolean {
    if (!isInternalFrame(raw)) {
        return false;
    }
    let frame;
    try {
        frame = JSON.parse(raw as string);
    } catch {
        return false;
    }
    const handler = handlers[frame?.type];
    if (!handler) {
        return false;
    }
    handler(frame);
    return true;
}
