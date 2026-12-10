/**
 * Who this desktop is on the device channel: a `deviceId` naming the
 * installation, and one stream id per server, both kept in `VRCXStorage`
 * (`VRCX.json`), which is this machine's own and never sent to a server.
 */
const DEVICE_ID_KEY = 'VRCX_DeviceId';
const STREAMS_KEY = 'VRCX_DeviceStreams';

/** The parts of `VRCXStorage` this uses; its calls resolve through the native bridge. */
export type IdentityStorage = {
    Get(key: string): Promise<string> | string;
    Set(key: string, value: string): unknown;
};

export type DeviceIdentity = {
    deviceId: string;
    /** The stream id stored for this server, or null before the first. */
    stream(): string | null;
    setStream(stream: string): Promise<void>;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readStreams(raw: string | null | undefined): Record<string, string> {
    try {
        const parsed = JSON.parse(raw || '{}');
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * Loads the identity for one server, `serverKey` being its outbox folder's
 * key. A missing or malformed device id is replaced with a new one.
 */
export async function loadIdentity(
    storage: IdentityStorage,
    serverKey: string,
    newId: () => string = () => crypto.randomUUID()
): Promise<DeviceIdentity> {
    let deviceId = String((await storage.Get(DEVICE_ID_KEY)) ?? '');
    if (!UUID.test(deviceId)) {
        deviceId = newId();
        await storage.Set(DEVICE_ID_KEY, deviceId);
    }
    const stored = readStreams(await storage.Get(STREAMS_KEY));
    let stream = typeof stored[serverKey] === 'string' && stored[serverKey] !== '' ? stored[serverKey] : null;
    return {
        deviceId,
        stream: () => stream,
        async setStream(next) {
            stream = next;
            // Read again, so another server's stream written since is kept.
            const streams = readStreams(await storage.Get(STREAMS_KEY));
            streams[serverKey] = next;
            await storage.Set(STREAMS_KEY, JSON.stringify(streams));
        }
    };
}
