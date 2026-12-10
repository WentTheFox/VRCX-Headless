/**
 * The link's RPC retries: one request id per call, kept across attempts; a
 * minute of retries with back-off; "not saved" only when no attempt can
 * have reached the server; and a change of unknown outcome settled by
 * `request.status` once the sync channel is back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createLink } from '../../../shared/link/link.ts';
import { RPC_TIMINGS, RPC_TOASTS, type RpcTarget } from '../../../shared/link/rpc.ts';
import type { RpcTransportResult } from '../../../shared/link/transport.ts';
import { fakeActions, FakeTransport, quietLog } from './fakes.ts';

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
});

afterEach(() => {
    vi.useRealTimers();
});

const ok = (result: unknown = 1): RpcTransportResult => ({
    kind: 'reply',
    status: 200,
    body: JSON.stringify({ ok: true, result })
});
const failed = (error: string, code?: string, status = 200): RpcTransportResult => ({
    kind: 'reply',
    status,
    body: JSON.stringify({ ok: false, error, ...(code ? { code } : {}) })
});
const NOT_STARTED = failed('starting', 'notStarted', 503);

type Sent = { at: number; target: string; method: string; args: unknown[]; id: string; timeoutMs: number | null };

/** A link whose transport answers each RPC with `answer`, recording what was sent and when. */
function setUp(answer: (sent: Sent, index: number) => RpcTransportResult | Promise<RpcTransportResult>) {
    const transport = new FakeTransport();
    const sent: Sent[] = [];
    transport.rpc = vi.fn(async (body: string, headers: Record<string, string>, options: any) => {
        const { target, method, args } = JSON.parse(body);
        const entry = {
            at: Date.now(),
            target,
            method,
            args,
            id: headers['X-Vrcx-Request'],
            timeoutMs: options.timeoutMs
        };
        sent.push(entry);
        return answer(entry, sent.length - 1);
    }) as any;
    const actions = fakeActions();
    const link = createLink({ transport, actions, clientId: 'client-aaaa', log: quietLog });
    return { transport, actions, link, sent };
}

/** Runs `promise` to its end with the fake clock, and returns how it settled. */
async function settle<T>(promise: Promise<T>, ms = RPC_TIMINGS.windowMs + 10_000) {
    const outcome = promise.then(
        (value) => ({ value }),
        (error: Error & { code?: string }) => ({ error })
    );
    await vi.advanceTimersByTimeAsync(ms);
    return outcome as Promise<{ value?: T; error?: Error & { code?: string } }>;
}

const WRITE: [RpcTarget, string, unknown[]] = ['config', 'setString', ['k', 'v']];
const READ: [RpcTarget, string, unknown[]] = ['config', 'getString', ['k', '']];

describe('link rpc retries', () => {
    it('retries for a minute with back-off from 0.5 s doubling to 5 s, with one request id', async () => {
        const { link, sent } = setUp(() => ({ kind: 'unknown', error: 'reset' }));
        const { error } = await settle(link.rpc(...WRITE));
        expect(error?.code).toBe('unknownOutcome');
        const start = sent[0].at;
        const gaps = sent.slice(1).map((s, i) => s.at - sent[i].at);
        expect(gaps.slice(0, 6)).toEqual([500, 1_000, 2_000, 4_000, 5_000, 5_000]);
        expect(gaps.every((gap) => gap <= 5_000)).toBe(true);
        expect(sent.at(-1).at - start).toBeLessThanOrEqual(RPC_TIMINGS.windowMs);
        expect(sent.at(-1).at - start + 5_000).toBeGreaterThan(RPC_TIMINGS.windowMs);
        expect(new Set(sent.map((s) => s.id)).size).toBe(1);
        expect(sent[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(sent[0].timeoutMs).toBe(30_000);
    });

    it('gives each call its own request id', async () => {
        const { link, sent } = setUp(() => ok());
        await link.rpc(...WRITE);
        await link.rpc(...WRITE);
        expect(sent[0].id).not.toBe(sent[1].id);
    });

    it.each<[string, RpcTransportResult]>([
        ['refused', { kind: 'refused' }],
        ['unknown', { kind: 'unknown', error: 'reset' }],
        ['a 500', { kind: 'reply', status: 500, body: '' }],
        ['a 502 from a proxy', { kind: 'reply', status: 502, body: '<html>' }],
        ['notStarted', NOT_STARTED]
    ])('retries %s and returns the next answer', async (_name, first) => {
        const { link, sent, actions } = setUp((_sent, index) => (index === 0 ? first : ok('stored')));
        const { value } = await settle(link.rpc(...WRITE), 1_000);
        expect(value).toBe('stored');
        expect(sent).toHaveLength(2);
        expect(sent[1].id).toBe(sent[0].id);
        expect(actions.toast).not.toHaveBeenCalled();
    });

    it.each<[string, RpcTransportResult, RegExp]>([
        ['a 400', failed('X-Vrcx-Request must be a UUID', undefined, 400), /UUID/],
        ['a 401', { kind: 'reply', status: 401, body: '' }, /Not authenticated/],
        ['a 404', { kind: 'reply', status: 404, body: '' }, /without JSON/],
        ['unknownOutcome', failed('stopped while it ran', 'unknownOutcome'), /stopped while it ran/],
        ['doneNoBody', failed('cannot be shown again', 'doneNoBody'), /cannot be shown again/],
        ['idMismatch', failed('used for a different call', 'idMismatch'), /different call/],
        ['staleBase', failed('written from an older version', 'staleBase'), /older version/]
    ])('does not retry %s', async (_name, answer, pattern) => {
        const { link, sent } = setUp(() => answer);
        const { error } = await settle(link.rpc(...WRITE), 5_000);
        expect(error?.message).toMatch(pattern);
        expect(error).toBeInstanceOf(Error);
        expect(sent).toHaveLength(1);
    });

    it('tells of an interrupted change, and of one done whose reply is gone, once', async () => {
        const interrupted = setUp(() => failed('stopped', 'unknownOutcome'));
        await settle(interrupted.link.rpc(...WRITE), 1_000);
        expect(interrupted.actions.toast.mock.calls).toEqual([['warning', RPC_TOASTS.interrupted]]);
        const noBody = setUp(() => failed('done', 'doneNoBody'));
        await settle(noBody.link.rpc('apikeys', 'create', ['label']), 1_000);
        expect(noBody.actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.savedNoReply]]);
    });
});

describe('the end of the retry window', () => {
    it('says "not saved" when every attempt was refused or not started', async () => {
        const { link, actions, sent, transport } = setUp((entry, index) =>
            entry.target === 'request' ? ok({ state: 'none' }) : index % 2 ? NOT_STARTED : { kind: 'refused' }
        );
        const { error } = await settle(link.rpc(...WRITE));
        expect(error?.code).toBe('notSaved');
        expect(error?.message).toMatch(/Could not reach the VRCX server.*not saved/);
        expect(sent.length).toBeGreaterThan(5);
        expect(actions.toast.mock.calls).toEqual([['error', RPC_TOASTS.notSaved]]);
        // Nothing to ask about later.
        await link.start();
        transport.hello();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent.filter((s) => s.target === 'request')).toHaveLength(0);
    });

    it('says the outcome is unknown when any attempt may have reached the server, once, and keeps the id', async () => {
        const { link, actions } = setUp((_sent, index) =>
            index === 3 ? { kind: 'unknown', error: 'timeout' } : { kind: 'refused' }
        );
        const { error } = await settle(link.rpc(...WRITE));
        expect(error?.code).toBe('unknownOutcome');
        expect(error).toBeInstanceOf(Error);
        expect(actions.toast.mock.calls).toEqual([['warning', RPC_TOASTS.mayNotBeSaved]]);
        expect(RPC_TOASTS.mayNotBeSaved).toMatch(/may not be saved; checking/);
    });

    it('rejects a read with no toast and keeps nothing', async () => {
        const { link, actions, transport, sent } = setUp((entry) =>
            entry.target === 'request' ? ok({ state: 'none' }) : { kind: 'unknown', error: 'reset' }
        );
        const { error } = await settle(link.rpc(...READ));
        expect(error?.message).toMatch(/Lost the VRCX server's answer to config.getString/);
        expect(actions.toast).not.toHaveBeenCalled();
        await link.start();
        transport.hello();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent.filter((s) => s.target === 'request')).toHaveLength(0);
    });

    // The settings snapshot is taken at start and on every resync, just after a server restart, when a lost
    // reply is most likely: its failure must not tell the person a change of theirs was lost.
    it.each([
        ['a lost reply', { kind: 'unknown', error: 'reset' }],
        ['every attempt refused', { kind: 'refused' }]
    ] as [string, RpcTransportResult][])(
        'treats the settings snapshot as a read after %s: no toast, nothing kept',
        async (_name, failure) => {
            const { link, actions, transport, sent } = setUp((entry) =>
                entry.target === 'request' ? ok({ state: 'none' }) : failure
            );
            const { error } = await settle(link.rpc('config', 'snapshot', []));
            expect(error?.code).toBeUndefined();
            expect(error?.message).toMatch(/config\.snapshot/);
            await link.start();
            transport.hello();
            await vi.advanceTimersByTimeAsync(0);
            expect(actions.toast).not.toHaveBeenCalled();
            expect(sent.filter((s) => s.target === 'request')).toHaveLength(0);
        }
    );

    it('treats a change to the temporary auto-accept list as a change, and reading it as a read', async () => {
        const { link } = setUp(() => ({ kind: 'unknown', error: 'reset' }));
        const enabled = await settle(link.rpc('tempAutoAccept', 'setEnabled', [true]));
        expect(enabled.error?.code).toBe('unknownOutcome');
        const userIds = await settle(link.rpc('tempAutoAccept', 'setUserIds', [['usr_a']]));
        expect(userIds.error?.code).toBe('unknownOutcome');
        const read = await settle(link.rpc('tempAutoAccept', 'get', []));
        expect(read.error?.message).toMatch(/Lost the VRCX server's answer to tempAutoAccept.get/);
    });
});

describe('a machine that sleeps through the retry window', () => {
    it('sends no attempt once the window has passed by the wall clock, and asks what became of the change', async () => {
        const { link, transport, actions, sent } = setUp((entry) =>
            entry.target === 'request' ? ok({ state: 'done', ok: true }) : { kind: 'unknown', error: 'reset' }
        );
        const outcome = settle(link.rpc(...WRITE), 0);
        await vi.advanceTimersByTimeAsync(0);
        expect(sent).toHaveLength(1);
        // Asleep for an hour during the back-off: the timer fires late, the wall clock has moved on.
        vi.setSystemTime(Date.now() + HOUR);
        await vi.advanceTimersByTimeAsync(RPC_TIMINGS.backoffFirstMs);
        const { error } = await outcome;
        expect(error?.code).toBe('unknownOutcome');
        expect(sent.filter((s) => s.target !== 'request')).toHaveLength(1);
        await link.start();
        transport.hello();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent.filter((s) => s.target === 'request').map((s) => s.args[0])).toEqual([sent[0].id]);
        expect(actions.toast.mock.calls.at(-1)).toEqual(['success', RPC_TOASTS.saved]);
    });
});

describe('a change kept while the link is connected', () => {
    it('is asked about at once, not at the next connection, and asked again when the question fails', async () => {
        let statusFails = true;
        const { link, transport, actions, sent } = setUp((entry) => {
            if (entry.target === 'request') {
                return statusFails ? failed('no', undefined, 400) : ok({ state: 'done', ok: true });
            }
            return entry.target === 'config' ? { kind: 'unknown', error: 'reset' } : ok();
        });
        /** Advances the clock with the server's heartbeats, so the link stays connected throughout. */
        async function connectedFor(ms: number) {
            for (let elapsed = 0; elapsed < ms; elapsed += 10_000) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- one heartbeat per step of the clock
                await vi.advanceTimersByTimeAsync(10_000);
                transport.send({ t: 'hb', seq: 0 });
            }
        }
        await link.start();
        transport.hello();
        await vi.advanceTimersByTimeAsync(0);
        const outcome = settle(link.rpc(...WRITE), 0);
        await connectedFor(RPC_TIMINGS.windowMs + 10_000);
        expect(link.state).toBe('connected');
        const { error } = await outcome;
        expect(error?.code).toBe('unknownOutcome');
        const statusCalls = () => sent.filter((s) => s.target === 'request');
        expect(statusCalls().length).toBeGreaterThanOrEqual(1);
        expect(statusCalls()[0].args[0]).toBe(sent[0].id);
        expect(actions.toast.mock.calls.at(-1)).toEqual(['warning', RPC_TOASTS.mayNotBeSaved]);
        statusFails = false;
        await connectedFor(RPC_TIMINGS.windowMs);
        expect(actions.toast.mock.calls.at(-1)).toEqual(['success', RPC_TOASTS.saved]);
        const asked = statusCalls().length;
        await connectedFor(5 * RPC_TIMINGS.windowMs);
        expect(statusCalls()).toHaveLength(asked);
    });
});

describe('settling kept ids on reconnect', () => {
    /** A link with one change of unknown outcome, then connected; `status` answers its `request.status`. */
    async function keptChange(status: (heldFor: number, asked: number) => RpcTransportResult, hoursLater = 0) {
        let asked = 0;
        let lost = true;
        const parts = setUp((entry) => {
            if (entry.target === 'request') {
                return status(entry.args[1] as number, asked++);
            }
            return lost ? { kind: 'unknown', error: 'reset' } : ok();
        });
        await settle(parts.link.rpc(...WRITE));
        const writeId = parts.sent[0].id;
        parts.actions.toast.mockClear();
        lost = false;
        vi.setSystemTime(Date.now() + hoursLater * HOUR);
        await parts.link.start();
        parts.transport.hello();
        await vi.advanceTimersByTimeAsync(0);
        return { ...parts, writeId, statusCalls: () => parts.sent.filter((s) => s.target === 'request') };
    }

    it.each<[string, Record<string, unknown>, [string, string]]>([
        ['done, ok', { state: 'done', ok: true, status: 200 }, ['success', RPC_TOASTS.saved]],
        [
            'done, not ok',
            { state: 'done', ok: false, error: 'refused by VRChat' },
            ['error', RPC_TOASTS.notSavedWith('refused by VRChat')]
        ],
        ['interrupted', { state: 'interrupted' }, ['warning', RPC_TOASTS.interrupted]],
        ['none', { state: 'none' }, ['error', RPC_TOASTS.neverArrived]],
        ['expired', { state: 'expired' }, ['warning', RPC_TOASTS.expired]]
    ])('reports %s', async (_name, answer, toast) => {
        const { actions, transport, writeId, statusCalls } = await keptChange(() => ok(answer));
        expect(statusCalls()).toHaveLength(1);
        expect(statusCalls()[0].args[0]).toBe(writeId);
        expect(actions.toast.mock.calls).toEqual([toast]);
        // Settled: not asked again on the next connection.
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(20_000);
        transport.hello({ resumed: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(statusCalls()).toHaveLength(1);
    });

    it('sends how long it has held the id, by the wall clock', async () => {
        const { statusCalls } = await keptChange(() => ok({ state: 'none' }));
        const heldFor = statusCalls()[0].args[1] as number;
        expect(Number.isInteger(heldFor)).toBe(true);
        expect(heldFor).toBeGreaterThanOrEqual(55_000);
        expect(heldFor).toBeLessThan(2 * RPC_TIMINGS.windowMs);
    });

    it('asks again after a back-off while the change is still running', async () => {
        const { actions, statusCalls } = await keptChange((_heldFor, asked) =>
            ok(asked < 2 ? { state: 'running' } : { state: 'done', ok: true })
        );
        expect(statusCalls()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(500);
        expect(statusCalls()).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(statusCalls()).toHaveLength(3);
        expect(actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.saved]]);
    });

    it('keeps the id when the status call fails, and asks on the next connection', async () => {
        let fail = true;
        const { transport, actions, statusCalls } = await keptChange(() =>
            fail ? failed('no', undefined, 400) : ok({ state: 'done', ok: true })
        );
        expect(statusCalls()).toHaveLength(1);
        expect(actions.toast).not.toHaveBeenCalled();
        fail = false;
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(20_000);
        transport.hello({ resumed: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(statusCalls()).toHaveLength(2);
        expect(actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.saved]]);
    });

    it('stops asking after repeated "running" answers, keeps the id, and asks on the next connection', async () => {
        let running = true;
        const { transport, actions, statusCalls } = await keptChange(() =>
            ok(running ? { state: 'running' } : { state: 'done', ok: true })
        );
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(statusCalls()).toHaveLength(RPC_TIMINGS.runningAsksMax);
        expect(actions.toast).not.toHaveBeenCalled();
        running = false;
        transport.closeFromServer(1006);
        await vi.advanceTimersByTimeAsync(20_000);
        transport.hello({ resumed: true });
        await vi.advanceTimersByTimeAsync(0);
        expect(statusCalls()).toHaveLength(RPC_TIMINGS.runningAsksMax + 1);
        expect(actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.saved]]);
    });

    it('after 25 hours asks with a heldFor past 23 hours, and an expired answer never says "not saved"', async () => {
        const { actions, statusCalls } = await keptChange(
            (heldFor) => ok(heldFor >= 23 * HOUR ? { state: 'expired' } : { state: 'none' }),
            25
        );
        expect(statusCalls()[0].args[1]).toBeGreaterThan(23 * HOUR);
        expect(actions.toast.mock.calls).toEqual([['warning', RPC_TOASTS.expired]]);
        expect(RPC_TOASTS.expired).not.toMatch(/not saved/i);
        expect(RPC_TOASTS.expired).toMatch(/check whether/);
    });
});

describe('replies not stored in full', () => {
    const PUT_USER = {
        url: 'https://api.vrchat.cloud/api/1/users/usr_00000000-0000-4000-8000-000000000001',
        method: 'PUT',
        body: '{"status":"busy"}'
    };

    it('re-reads with the read twin when the reply is unavailable', async () => {
        const { link, sent, actions } = setUp((entry) =>
            entry.args[0] && (entry.args[0] as any).method === 'GET'
                ? ok({ Item1: 200, Item2: '{"id":"usr"}' })
                : failed('gone', 'bodyUnavailable')
        );
        const { value } = await settle(link.rpc('webapi', 'Execute', [PUT_USER]), 1_000);
        expect(value).toEqual({ Item1: 200, Item2: '{"id":"usr"}' });
        expect(sent[1].args[0]).toEqual({ url: 'https://api.vrchat.cloud/api/1/auth/user', method: 'GET' });
        expect(sent[1].id).not.toBe(sent[0].id);
        expect(actions.toast).not.toHaveBeenCalled();
    });

    it('says the change was saved when its read twin fails', async () => {
        const { link, sent, actions } = setUp((entry) =>
            (entry.args[0] as any)?.method === 'GET'
                ? failed('not found', undefined, 404)
                : failed('gone', 'bodyUnavailable')
        );
        const { error } = await settle(link.rpc('webapi', 'Execute', [PUT_USER]), 1_000);
        expect(error?.code).toBe('bodyUnavailable');
        expect(sent).toHaveLength(2);
        expect(actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.savedNoReply]]);
    });

    it('rejects and says the change was saved when there is no twin', async () => {
        const { link, sent, actions } = setUp(() => failed('gone', 'bodyUnavailable'));
        const { error } = await settle(link.rpc('db', 'addFriendLogHistoryArray', [[]]), 1_000);
        expect(error?.code).toBe('bodyUnavailable');
        expect(sent).toHaveLength(1);
        expect(actions.toast.mock.calls).toEqual([['success', RPC_TOASTS.savedNoReply]]);
    });
});

describe('timeouts and refusals', () => {
    it('sends database maintenance with no timeout', async () => {
        const { link, sent } = setUp(() => ok());
        await link.rpc('db', 'vacuum');
        await link.rpc('db', 'optimize');
        await link.rpc('db', 'getGpsTableSize');
        expect(sent.map((s) => s.timeoutMs)).toEqual([null, null, 30_000]);
    });

    it('sends nothing in versionMismatch, and stops retrying when the link enters it', async () => {
        const { link, transport, sent } = setUp(() => ({ kind: 'refused' }));
        await link.start();
        const call = settle(link.rpc(...WRITE));
        await vi.advanceTimersByTimeAsync(600);
        const before = sent.length;
        transport.closeFromServer(4002, JSON.stringify({ client: 'older', serverVersion: '1.0' }));
        const { error } = await call;
        expect(error?.message).toMatch(/versionMismatch/);
        expect(sent.length).toBe(before);
        await expect(link.rpc(...WRITE)).rejects.toThrow(/versionMismatch/);
        expect(sent.length).toBe(before);
    });

    it.each<[string, (transport: FakeTransport) => void]>([
        ['the session ends', (transport) => transport.closeFromServer(4005)],
        ['the link enters versionMismatch', (transport) => transport.closeFromServer(4002, '{}')]
    ])('ends a write that may have run on the unknown outcome when %s during back-off', async (_name, end) => {
        const { link, transport, actions, sent } = setUp(() => ({ kind: 'unknown', error: 'reply lost' }));
        await link.start();
        transport.hello();
        const call = link.rpc(...WRITE).catch((err: Error & { code?: string }) => err);
        await vi.advanceTimersByTimeAsync(100);
        end(transport);
        await vi.advanceTimersByTimeAsync(1_000);
        const error = await call;
        expect(error?.code).toBe('unknownOutcome');
        expect(sent).toHaveLength(1);
        expect(actions.toast.mock.calls).toEqual([['warning', RPC_TOASTS.mayNotBeSaved]]);
    });

    it('ends a write that may have run on the unknown outcome when a later attempt is not authenticated', async () => {
        const { link, actions, sent } = setUp((_entry, index) =>
            index === 0 ? { kind: 'unknown', error: 'reply lost' } : { kind: 'reply', status: 401, body: '' }
        );
        const { error } = await settle(link.rpc(...WRITE), 2_000);
        expect(error?.code).toBe('unknownOutcome');
        expect(sent).toHaveLength(2);
        expect(actions.toast.mock.calls).toEqual([['warning', RPC_TOASTS.mayNotBeSaved]]);
    });
});
