/**
 * Where a device's events go once the stream has put them in order: one call
 * per event, in number order, never two at once for the same device. The
 * event's number is acknowledged when the call answers `done`; when it answers
 * `wait`, the batch stops before that event, which the device sends again.
 *
 * `createStateSink` records only the game state: a `state` event updates the
 * registry and opens or closes the device's session, and log and notification
 * lines are acknowledged unread, without moving the device's log cursor.
 * `serve` uses device ingest (`server/src/ingest/device-ingest.ts`), which
 * processes the lines and uses this sink for `state` events.
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { DeviceEntry } from './registry.ts';
import type { Seat } from './seat.ts';

export interface EventSink {
    handle(device: DeviceEntry, event: DeviceEventType): Promise<'done' | 'wait'>;
    /** Why the device's events are refused, for health; none by default. */
    faultOf?(deviceId: string): string | null;
}

export function createStateSink(seat: Seat): EventSink {
    return {
        async handle(device, event) {
            if (event.kind !== 'state') {
                return 'done';
            }
            device.gameRunning = event.gameRunning;
            device.steamVRRunning = event.steamVRRunning;
            device.stateAt = event.at;
            if (event.gameRunning) {
                // Two devices can both be admitted while the seat is free; the one that loses waits, and its
                // game-running event is kept so it takes the seat once the other's session ends.
                if (!(await seat.open(device))) {
                    return 'wait';
                }
            } else {
                await seat.close(device, 'game stopped');
            }
            return 'done';
        }
    };
}
