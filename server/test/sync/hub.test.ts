import { afterEach, describe, expect, it, vi } from 'vitest';

import { PROTOCOL } from '../../../shared/protocol/version.ts';
import { createSyncHub } from '../../src/sync/hub.ts';
import { FakeSocket } from './fake-socket.ts';

const SERVER_VERSION = '20261114.10';

function hub(options: Parameters<typeof createSyncHub>[0] = {}) {
    return createSyncHub({
        randomEpoch: () => 'epoch-1',
        serverVersion: SERVER_VERSION,
        serverName: 'test',
        ...options
    });
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('sync hub', () => {
    it('numbers replicated messages one by one across types, and never hb', () => {
        const h = hub();
        expect(h.publish({ t: 'vrc', raw: '{}' })).toBe(1);
        expect(h.publish({ t: 'config', key: 'k', removed: false, version: 0, by: null })).toBe(2);
        expect(h.publish({ t: 'hb', seq: 2 })).toBeNull();
        expect(h.publish({ t: 'observed', kind: 'groupInstances', items: [], by: null })).toBe(3);
        for (const t of ['row', 'changed', 'notification', 'notice']) {
            h.publish({ t });
        }
        expect(h.stats().seq).toBe(7);
        expect(h.stats().buffer.size).toBe(7);
    });

    it('serialises each message once and sends the same text to every session', () => {
        const h = hub();
        const a = new FakeSocket();
        const b = new FakeSocket();
        h.connect(a, { client: 'client-aaaa' });
        h.connect(b, { client: 'client-bbbb' });
        const stringify = vi.spyOn(JSON, 'stringify');
        h.publish({ t: 'vrc', raw: 'frame' });
        expect(stringify).toHaveBeenCalledTimes(1);
        expect(a.sent.at(-1)).toBe(b.sent.at(-1));
        expect(JSON.parse(a.sent.at(-1))).toEqual({ t: 'vrc', raw: 'frame', seq: 1 });
    });

    it('opens with hello', () => {
        const h = hub();
        h.publish({ t: 'vrc', raw: '{}' });
        const socket = new FakeSocket();
        h.connect(socket, { client: 'client-aaaa' });
        expect(socket.frames()[0]).toEqual({
            t: 'hello',
            protocol: PROTOCOL,
            serverVersion: SERVER_VERSION,
            epoch: 'epoch-1',
            seq: 1,
            resumed: false,
            server: 'test'
        });
    });

    it('trims the epoch to 64 characters', () => {
        expect(createSyncHub({ randomEpoch: () => 'x'.repeat(100) }).epoch).toHaveLength(64);
        expect(createSyncHub().epoch).toMatch(/^[0-9a-f]{32}$/);
    });

    describe('resumePlan', () => {
        it('refuses a wrong epoch or a missing after', () => {
            const h = hub();
            h.publish({ t: 'vrc', raw: '{}' });
            expect(h.resumePlan('other', 0)).toEqual({ kind: 'resync' });
            expect(h.resumePlan(undefined, 0)).toEqual({ kind: 'resync' });
            expect(h.resumePlan('epoch-1', undefined)).toEqual({ kind: 'resync' });
        });

        it('refuses a seq the buffer has rolled past', () => {
            const h = hub({ limits: { buffer: { maxCount: 2 } } });
            for (let i = 0; i < 5; i++) h.publish({ t: 'vrc', raw: '{}' });
            expect(h.resumePlan('epoch-1', 2)).toEqual({ kind: 'resync' });
            expect(h.resumePlan('epoch-1', 3).kind).toBe('resume');
        });

        it('refuses a replay over the limit and accepts one exactly at it', () => {
            const h = hub();
            h.publish({ t: 'vrc', raw: 'a'.repeat(100) });
            const bytes = h.stats().buffer.bytes;
            const exact = hub({ limits: { maxResumeBytes: bytes } });
            exact.publish({ t: 'vrc', raw: 'a'.repeat(100) });
            expect(exact.resumePlan('epoch-1', 0).kind).toBe('resume');
            const over = hub({ limits: { maxResumeBytes: bytes - 1 } });
            over.publish({ t: 'vrc', raw: 'a'.repeat(100) });
            expect(over.resumePlan('epoch-1', 0)).toEqual({ kind: 'resync' });
            expect(exact.stats().resumesRefusedForSize).toBe(0);
            expect(over.stats().resumesRefusedForSize).toBe(1);
        });

        it('resumes an empty gap with nothing to replay', () => {
            const h = hub();
            h.publish({ t: 'vrc', raw: '{}' });
            expect(h.resumePlan('epoch-1', 1)).toEqual({ kind: 'resume', entries: [] });
        });
    });

    it('replays what a resuming client missed, after hello', () => {
        const h = hub();
        for (let i = 1; i <= 3; i++) h.publish({ t: 'vrc', raw: `f${i}` });
        const socket = new FakeSocket();
        h.connect(socket, { client: 'client-aaaa', epoch: 'epoch-1', after: 1 });
        const frames = socket.frames();
        expect(frames[0]).toMatchObject({ t: 'hello', resumed: true, seq: 3 });
        expect(frames.slice(1).map((f) => f.seq)).toEqual([2, 3]);
    });

    it('closes an older connection with the same client id with 4004', () => {
        const h = hub();
        const first = new FakeSocket();
        h.connect(first, { client: 'client-aaaa' });
        const second = new FakeSocket();
        h.connect(second, { client: 'client-aaaa' });
        expect(first.closedWith?.code).toBe(4004);
        expect(second.closedWith).toBeNull();
        expect(h.stats().sessions).toBe(1);
    });

    it('closes the sessions a predicate picks, at once', () => {
        const h = hub();
        const a = new FakeSocket();
        const b = new FakeSocket();
        h.connect(a, { client: 'client-aaaa' }, { jti: 'j1' });
        h.connect(b, { client: 'client-bbbb' }, { jti: 'j2' });
        h.closeWhere((session) => session.jti === 'j1', 4005);
        expect(a.closedWith?.code).toBe(4005);
        expect(b.closedWith).toBeNull();
        expect(h.stats().sessions).toBe(1);
    });

    it('records when the pipeline last sent a frame', () => {
        let now = 1000;
        const h = hub({ now: () => now });
        expect(h.stats().lastPipelineFrameAt).toBeNull();
        now = 5000;
        h.notePipelineFrame();
        expect(h.stats().lastPipelineFrameAt).toBe(5000);
    });

    it('rotates the epoch, clears the replay, resets numbering and closes sessions with 4006', () => {
        let n = 0;
        const h = hub({ randomEpoch: () => `epoch-${++n}` });
        const socket = new FakeSocket();
        h.connect(socket, { client: 'client-aaaa' }, { jti: 'j1' });
        h.publish({ t: 'vrc', raw: 'old account' });
        expect(h.epoch).toBe('epoch-1');
        expect(h.stats()).toMatchObject({ epoch: 'epoch-1', seq: 1 });

        const next = h.rotateEpoch();
        expect(next).toBe('epoch-2');
        expect(h.epoch).toBe('epoch-2');
        expect(socket.closedWith).toEqual({ code: 4006, reason: 'Account changed' });
        expect(h.stats()).toMatchObject({
            epoch: 'epoch-2',
            seq: 0,
            sessions: 0,
            buffer: { size: 0, bytes: 0, firstSeq: null }
        });
        expect(h.resumePlan('epoch-1', 1)).toEqual({ kind: 'resync' });
        expect(h.resumePlan('epoch-2', 0)).toEqual({ kind: 'resume', entries: [] });
        // New messages start at 1 again in the new epoch.
        expect(h.publish({ t: 'vrc', raw: 'new account' })).toBe(1);
        const fresh = new FakeSocket();
        h.connect(fresh, { client: 'client-bbbb' });
        expect(fresh.frames()[0]).toMatchObject({ epoch: 'epoch-2', seq: 1, resumed: false });
    });

    it('closes every session with the given code and counts sessions per session id', () => {
        const h = hub();
        const a = new FakeSocket();
        const b = new FakeSocket();
        h.connect(a, { client: 'client-aaaa' }, { jti: 'j1' });
        h.connect(b, { client: 'client-bbbb' }, { jti: 'j1' });
        expect(h.stats().byJti.get('j1')).toBe(2);
        expect(h.stats().clients.map((client) => [client.clientId, client.jti, client.lastPongAt])).toEqual([
            ['client-aaaa', 'j1', null],
            ['client-bbbb', 'j1', null]
        ]);
        h.closeAll(4003, 'bye');
        expect(a.closedWith?.code).toBe(4003);
        expect(b.closedWith?.code).toBe(4003);
        expect(h.stats().sessions).toBe(0);
    });
});
