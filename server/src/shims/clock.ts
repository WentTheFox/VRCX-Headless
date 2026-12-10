/**
 * Server-side override of `src/shared/utils/clock.js`, aliased in
 * `server/aliases.ts`.
 *
 * `src/stores/activity.js` uses this as the "now" that bounds a still-open
 * self activity session: the last `gamelog_location` row, whose `time` stays
 * 0 until the play ends. `buildSessionsFromGamelog`
 * (`src/shared/utils/activityEngine.js`) fills such a row with
 * `min(now - start, 24h)`. With the server's own `Date.now()`, a server left
 * running with no desktop open manufactured up to 24 hours of "online" after
 * the last join on every cache rebuild, which skewed the Activity tab's
 * overlap towards 100%.
 *
 * So "now" is the last instant a desktop is known to have been there: the
 * wall clock while the seat holder (the desktop whose game session is open)
 * is in touch, otherwise its last contact, or with no session open the
 * newest last contact of any desktop. Before any desktop is known it is the
 * time the server started, so an open row never reads as online further back
 * than this process.
 */
import type { DeviceEntry, DeviceRegistry } from '../device/registry.ts';

type Horizon = {
    registry: Pick<DeviceRegistry, 'list'>;
    /** Whether a device's open session is in touch, rather than silent long enough to count as detached */
    attached(device: DeviceEntry): boolean;
};

const startedAt = Date.now();
let horizon: Horizon | null = null;

/** Bounds "now" by the device registry from here on; `serve` calls it once the device channel exists. */
export function useDeviceHorizon(source: Horizon | null) {
    horizon = source;
}

export function now(): number {
    const devices = horizon?.registry.list() ?? [];
    const holder = devices.find((device) => device.sessionOpen);
    if (holder !== undefined && horizon.attached(holder)) {
        return Date.now();
    }
    if (holder?.lastContact != null) {
        return holder.lastContact;
    }
    let newest: number | null = null;
    for (const device of devices) {
        if (device.lastContact !== null && (newest === null || device.lastContact > newest)) {
            newest = device.lastContact;
        }
    }
    return newest ?? startedAt;
}
