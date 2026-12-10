/**
 * The sync channel's and RPC's schemas: each takes a well-formed sample and
 * refuses a malformed one.
 */
import { describe, expect, it } from 'vitest';

import {
    Changed,
    Config,
    ConfigSnapshot,
    ConnectQuery,
    Heartbeat,
    Hello,
    Notice,
    Notification,
    Observed,
    ProtocolCloseReason,
    Resync,
    Row,
    ServerMessage,
    VrcFrame
} from '../../../shared/protocol/messages.ts';
import { RequestId, RequestStatusArgs, RequestStatusReply, RpcReply } from '../../../shared/protocol/rpc.ts';

const CLIENT = 'client_ab12-XY';
const UUID = '0b6f1c2e-5a4d-4e8b-9c3f-7d2a1b0e6f59';

const hello = {
    t: 'hello',
    protocol: 1,
    serverVersion: '20261114.10',
    epoch: 'e1',
    seq: 0,
    resumed: false,
    server: 'home'
};
const vrc = { t: 'vrc', seq: 1, raw: '{"type":"friend-online"}' };
const observed = { t: 'observed', seq: 2, kind: 'groupInstances', items: [{ id: 'grp_1' }], by: null };
const row = { t: 'row', seq: 3, set: 'feed.gps', rows: [{ userId: 'usr_1', location: 'wrld_1' }] };
const changed = { t: 'changed', seq: 4, set: 'friendLog', by: CLIENT };
const notification = { t: 'notification', seq: 5, json: { id: 'not_1' } };
const toast = { t: 'notice', seq: 6, kind: 'toast', level: 'info', text: 'Auto invite sent' };
const bundles = { t: 'notice', seq: 7, kind: 'inventoryBundles', items: [{ id: 'inv_1', name: 'x' }] };
const config = { t: 'config', seq: 8, key: 'vrcx_theme', value: 'dark', removed: false, version: 0, by: CLIENT };
const resync = { t: 'resync', reason: 'pipeline' };
const heartbeat = { t: 'hb', seq: 0 };

const SAMPLES: [string, { safeParse(value: unknown): { success: boolean } }, unknown, unknown][] = [
    ['Hello', Hello, hello, { ...hello, serverVersion: '2026.11.14' }],
    ['VrcFrame', VrcFrame, vrc, { ...vrc, seq: 0 }],
    ['Observed', Observed, observed, { ...observed, kind: 'favorite' }],
    ['Row', Row, row, { ...row, rows: [] }],
    ['Changed', Changed, changed, { ...changed, by: 'short' }],
    ['Notification', Notification, notification, { ...notification, seq: -1 }],
    ['Notice (toast)', Notice, toast, { ...toast, text: 'x'.repeat(501) }],
    ['Notice (items)', Notice, bundles, { ...bundles, items: [] }],
    ['Config', Config, config, { ...config, version: -1 }],
    ['Resync', Resync, resync, { ...resync, reason: 'other' }],
    ['Heartbeat', Heartbeat, heartbeat, { t: 'hb', seq: 1.5 }]
];

describe('sync messages', () => {
    it.each(SAMPLES)('%s parses a valid sample and refuses a malformed one', (_name, schema, valid, malformed) => {
        expect(schema.safeParse(valid).success).toBe(true);
        expect(schema.safeParse(malformed).success).toBe(false);
    });

    it('ServerMessage parses every message type', () => {
        const types = new Set<string>();
        for (const [, , valid] of SAMPLES) {
            const parsed = ServerMessage.parse(valid);
            types.add(parsed.t);
        }
        expect([...types].toSorted()).toEqual(
            [
                'changed',
                'config',
                'hb',
                'hello',
                'notice',
                'notification',
                'observed',
                'resync',
                'row',
                'vrc'
            ].toSorted()
        );
        expect(ServerMessage.safeParse({ t: 'unknown', seq: 1 }).success).toBe(false);
    });

    it('Hello with another protocol number still parses, so the client can handle it', () => {
        expect(Hello.parse({ ...hello, protocol: 99 }).protocol).toBe(99);
    });

    it('Config accepts version 0, meaning unversioned, and a removal with no value', () => {
        expect(Config.safeParse({ ...config, version: 0 }).success).toBe(true);
        const removed = Config.parse({ t: 'config', seq: 9, key: 'k', removed: true, version: 0, by: null });
        expect('value' in removed).toBe(false);
    });

    it('Observed keeps groupInstances and the catch-up flag', () => {
        expect(Observed.parse({ ...observed, catchUp: true }).catchUp).toBe(true);
    });
});

describe('ConnectQuery', () => {
    it('coerces the numbers a query string carries', () => {
        expect(ConnectQuery.parse({ protocol: '1', client: CLIENT, epoch: 'e1', after: '42' })).toEqual({
            protocol: 1,
            client: CLIENT,
            epoch: 'e1',
            after: 42
        });
        expect(ConnectQuery.parse({ protocol: '1', client: CLIENT })).toEqual({ protocol: 1, client: CLIENT });
    });

    it.each([
        ['a client id too short', { protocol: '1', client: 'abc' }],
        ['a client id with other characters', { protocol: '1', client: 'client id!' }],
        ['a client id too long', { protocol: '1', client: 'x'.repeat(65) }],
        ['no protocol', { client: CLIENT }],
        ['a protocol that is not a number', { protocol: 'one', client: CLIENT }],
        ['a negative after', { protocol: '1', client: CLIENT, after: '-1' }]
    ])('refuses %s', (_name, query) => {
        expect(ConnectQuery.safeParse(query).success).toBe(false);
    });
});

describe('ProtocolCloseReason', () => {
    it('fits within a WebSocket close reason for the longest server version', () => {
        const longest = { client: 'older', serverVersion: `99999999.${Number.MAX_SAFE_INTEGER}` };
        expect(ProtocolCloseReason.safeParse(longest).success).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(longest))).toBeLessThanOrEqual(123);
    });

    it('refuses a full version or another side', () => {
        expect(ProtocolCloseReason.safeParse({ client: 'older', serverVersion: '20261114.10.0' }).success).toBe(false);
        expect(ProtocolCloseReason.safeParse({ client: 'same', serverVersion: '20261114.10' }).success).toBe(false);
    });
});

describe('ConfigSnapshot', () => {
    it('takes values, values over the size limit and tombstones', () => {
        const snapshot = {
            keys: {
                vrcx_theme: { value: 'dark', version: 3 },
                vrcx_big: { version: 1 },
                vrcx_gone: { removed: true, version: 4 }
            }
        };
        expect(ConfigSnapshot.safeParse(snapshot).success).toBe(true);
    });

    it('refuses a value that is not the stored string', () => {
        expect(ConfigSnapshot.safeParse({ keys: { k: { value: 1, version: 0 } } }).success).toBe(false);
    });
});

describe('RPC replies', () => {
    it('RequestId is a UUID', () => {
        expect(RequestId.safeParse(UUID).success).toBe(true);
        expect(RequestId.safeParse('not-a-uuid').success).toBe(false);
    });

    it('RpcReply takes a success, a plain failure and a coded one', () => {
        expect(RpcReply.safeParse({ ok: true, result: [1] }).success).toBe(true);
        expect(RpcReply.safeParse({ ok: true }).success).toBe(true);
        expect(RpcReply.safeParse({ ok: false, error: 'Unknown RPC method' }).success).toBe(true);
        expect(RpcReply.safeParse({ ok: false, error: 'saved', code: 'doneNoBody', status: 200 }).success).toBe(true);
        expect(
            RpcReply.safeParse({ ok: false, error: 'stale', code: 'staleBase', current: { value: [], version: 2 } })
                .success
        ).toBe(true);
    });

    it('RpcReply refuses an unknown code or a failure without its error', () => {
        expect(RpcReply.safeParse({ ok: false, error: 'x', code: 'retryLater' }).success).toBe(false);
        expect(RpcReply.safeParse({ ok: false }).success).toBe(false);
    });

    it('RequestStatusArgs is an id and how long it was held', () => {
        expect(RequestStatusArgs.safeParse([UUID, 1500]).success).toBe(true);
        expect(RequestStatusArgs.safeParse([UUID, -1]).success).toBe(false);
        expect(RequestStatusArgs.safeParse(['x', 0]).success).toBe(false);
    });

    it.each([
        [{ state: 'done', ok: true, status: 200 }, true],
        [{ state: 'running' }, true],
        [{ state: 'interrupted' }, true],
        [{ state: 'none' }, true],
        [{ state: 'expired' }, true],
        [{ state: 'done' }, false],
        [{ state: 'lost' }, false]
    ])('RequestStatusReply %j parses: %s', (reply, ok) => {
        expect(RequestStatusReply.safeParse(reply).success).toBe(ok);
    });
});
