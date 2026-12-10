/**
 * Where a device's events go once the stream has put them in order: one call
 * per event, in number order, never two at once for the same device. The
 * event's number is acknowledged when the call answers `done`; when it answers
 * `wait`, the batch stops before that event, which the device sends again.
 *
 * Until the server processes game-log lines itself, the sink records only the
 * game state: a `state` event updates the registry and opens or closes the
 * device's session, and log and notification lines are acknowledged unread,
 * without moving the device's log cursor.
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { DeviceEntry } from './registry.ts';
import type { Seat } from './seat.ts';

export interface EventSink {
    handle(device: DeviceEntry, event: DeviceEventType): Promise<'done' | 'wait'>;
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
