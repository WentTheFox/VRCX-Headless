/**
 * Where a device's events go once the stream has put them in order: one call
 * per event, in number order, never two at once for the same device. The
 * event's number is acknowledged when the call answers `done`; when it answers
 * `wait`, the batch stops before that event, which the device sends again.
 *
 * `createStateSink` records only the game state: a `state` event updates the
 * registry and opens or closes the device's session (`session.ts`), and log
 * and notification lines are acknowledged unread, without moving the device's
 * log cursor. `serve` uses device ingest (`server/src/ingest/device-ingest.ts`),
 * which processes the lines and follows the session the same way.
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { DeviceEntry } from './registry.ts';
import type { Sessions } from './session.ts';

export interface EventSink {
    handle(device: DeviceEntry, event: DeviceEventType): Promise<'done' | 'wait'>;
    /** An empty batch from an admitted device: it has sent everything it had. */
    keepAlive?(device: DeviceEntry): Promise<void>;
    /** Why the device's events are refused, for health; none by default. */
    faultOf?(deviceId: string): string | null;
}

export function createStateSink(sessions: Sessions): EventSink {
    return {
        async handle(device, event) {
            if (event.kind !== 'state') {
                return 'done';
            }
            return (await sessions.onState(device, event)).result;
        },
        async keepAlive(device) {
            await sessions.onKeepAlive(device);
        }
    };
}
