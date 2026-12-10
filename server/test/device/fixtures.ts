/**
 * What the device-channel tests share: a scratch database, a channel over it,
 * well-formed requests, and a real listening server signed in once, with the
 * bearer token and the cookie of that one session.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { DeviceBatchType, DeviceEventType, DeviceHelloType } from '../../../shared/protocol/device.ts';
import { createDeviceChannel, type DeviceChannelOptions } from '../../src/device/channel.ts';
import type { Sessions } from '../../src/device/session.ts';
import type { EventSink } from '../../src/device/sink.ts';
import type { SQLiteContract } from '../../src/db/database.ts';
import { migrate, openDatabase } from '../../src/db/database.ts';
import { setServerTotp } from '../../src/http-auth.ts';
import { createHttpServer, type HttpServerOptions } from '../../src/http-server.ts';
import { generateTotpCode, generateTotpSecret } from '../../src/totp.ts';

export async function scratchDatabase(prefix = 'vrcx-device-') {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    const handle: any = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
    // The game-log tables the unseen-device cursor reads.
    await migrate(handle);
    return {
        handle,
        async close() {
            await handle.close();
            rmSync(dir, { recursive: true, force: true });
        }
    };
}

/**
 * A sink that records only the game state: a `state` event opens or closes
 * the device's session, and log and notification lines are acknowledged
 * unread. For the channel's own tests, which need no game-log flow; `serve`
 * always uses device ingest.
 */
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
        },
        faultOf: () => null
    };
}

/** A channel over `sql` whose sink is the state-only one unless another is given. */
export function stateChannel(
    sql: () => SQLiteContract,
    options: Omit<DeviceChannelOptions, 'sink'> & Partial<Pick<DeviceChannelOptions, 'sink'>> = {}
) {
    return createDeviceChannel(sql, { sink: createStateSink, ...options });
}

export async function scratchChannel(
    options: Omit<DeviceChannelOptions, 'sink'> & Partial<Pick<DeviceChannelOptions, 'sink'>> = {}
) {
    const db = await scratchDatabase();
    return { ...db, channel: stateChannel(() => db.handle.sql, options) };
}

export function hello(fields: Partial<DeviceHelloType> = {}): DeviceHelloType {
    return {
        deviceId: randomUUID(),
        name: 'Desk',
        platform: 'windows',
        stream: 'stream-1',
        gameRunning: false,
        steamVRRunning: false,
        ...fields
    };
}

export function logEvent(n: number): DeviceEventType {
    return { kind: 'log', n, replay: false, item: ['output_log.txt', '2026-12-10T10:00:00.000Z', 'location'] };
}

export function stateEvent(n: number, gameRunning: boolean, at = '2026-12-10T10:00:00.000Z'): DeviceEventType {
    return { kind: 'state', n, at, initial: false, gameRunning, steamVRRunning: false };
}

export function batch(
    device: Pick<DeviceHelloType, 'deviceId' | 'stream'>,
    first: number,
    events: DeviceEventType[],
    fields: Partial<DeviceBatchType> = {}
): DeviceBatchType {
    return {
        deviceId: device.deviceId,
        stream: device.stream,
        first,
        gameRunning: false,
        steamVRRunning: false,
        events,
        ...fields
    };
}

/** A listening server on a free port, signed in once with `/api/login`: its token and its cookie are one session. */
export async function signedInServer(options: HttpServerOptions = {}) {
    const db = await scratchDatabase('vrcx-device-http-');
    await db.handle.configRepository.init();
    const secret = generateTotpSecret();
    await setServerTotp(db.handle, secret);
    const { server, closeSockets } = await createHttpServer(db.handle, {
        publicOrigin: null,
        deviceChannel: stateChannel(() => db.handle.sql),
        ...options
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
    const login = await fetch(`${origin}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: generateTotpCode(secret) })
    });
    const token: string = (await login.json()).token;
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
    return {
        handle: db.handle,
        origin,
        token,
        cookie,
        /** POSTs JSON as the desktop does, with the bearer token. */
        post(route: string, body: unknown, headers: Record<string, string> = { Authorization: `Bearer ${token}` }) {
            return fetch(`${origin}${route}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...headers },
                body: JSON.stringify(body)
            });
        },
        async close() {
            closeSockets(true);
            await new Promise((resolve) => server.close(resolve));
            await db.close();
        }
    };
}
