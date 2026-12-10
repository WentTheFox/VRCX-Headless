/**
 * The device channel's ends in the main process, as the preload exposes them
 * on `window.vrcxDesktopAgent`: the outbox files and the four routes, each a
 * request the main process makes with this desktop's bearer session.
 */
import type { OutboxFiles } from './outbox.ts';
import type { DeviceTransport } from './sender.ts';

export type DesktopDeviceAgent = {
    outboxRead: OutboxFiles['read'];
    outboxAppend: OutboxFiles['append'];
    outboxTrim: OutboxFiles['trim'];
    deviceHello: DeviceTransport['hello'];
    deviceEvents: DeviceTransport['events'];
};

export function outboxFilesFrom(agent: DesktopDeviceAgent): OutboxFiles {
    return {
        read: () => agent.outboxRead(),
        append: (key, records, durable) => agent.outboxAppend(key, records, durable),
        trim: (key, seqs) => agent.outboxTrim(key, seqs)
    };
}

export function deviceTransportFrom(agent: DesktopDeviceAgent): DeviceTransport {
    return {
        hello: (body) => agent.deviceHello(body),
        events: (body) => agent.deviceEvents(body)
    };
}
