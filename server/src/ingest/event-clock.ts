/**
 * The time of the device event the server last ran in its shared game state:
 * a line's own time, or a state change's. The Current Instance snapshot reads
 * it, so a player's leave time and the snapshot's update time are when the
 * game saw them, not when the server got round to the line (a desktop that
 * was offline sends its lines late).
 */
import type { DeviceEventType } from '../../../shared/protocol/device.ts';

let eventTime: number | null = null;

/** A device time as epoch ms; LogWatcher's times carry a zone, the fixtures' do not. */
export function deviceTimeMs(dt: unknown): number | null {
    if (typeof dt !== 'string' || dt === '') {
        return null;
    }
    const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/.test(dt) ? dt : `${dt}Z`);
    return Number.isNaN(ms) ? null : ms;
}

/** Notes the time of an event about to run in the shared state; an event without a readable time leaves it. */
export function noteEventTime(event: DeviceEventType) {
    const ms = deviceTimeMs(event.kind === 'state' ? event.at : event.item[1]);
    if (ms !== null) {
        eventTime = ms;
    }
}

/** The last event's time, or the server's clock before any event has run. */
export function eventNow(): number {
    return eventTime ?? Date.now();
}

/** Forgets the last event's time. For tests. */
export function resetEventTime() {
    eventTime = null;
}
