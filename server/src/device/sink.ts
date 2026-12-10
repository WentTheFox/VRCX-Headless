/**
 * Where a device's events go once the stream has put them in order: one call
 * per event, in number order, never two at once for the same device. The
 * event's number is acknowledged when the call answers `done`; when it answers
 * `wait`, the batch stops before that event, which the device sends again.
 *
 * `serve` uses device ingest (`server/src/ingest/device-ingest.ts`), which
 * processes the lines and opens and closes the device's session
 * (`session.ts`).
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';
import type { DeviceEntry } from './registry.ts';

export interface EventSink {
    handle(device: DeviceEntry, event: DeviceEventType): Promise<'done' | 'wait'>;
    /** An empty batch from an admitted device: it has sent everything it had. */
    keepAlive(device: DeviceEntry): Promise<void>;
    /** Why the device's events are refused, for health, or null. */
    faultOf(deviceId: string): string | null;
}
