/**
 * The temporary auto-accept list the server holds: its RPC methods, what it
 * stores, its end after the set hours (also across a restart), and that no
 * client reaches its key through the `config` target.
 */
import { describe, expect, it, vi } from 'vitest';

import {
    createTempAutoAccept,
    TEMP_AUTO_ACCEPT_KEY,
    type TempAutoAcceptDeps
} from '../src/features/temp-auto-accept.ts';
import { checkConfigWrite, readConfigForClient } from '../src/rpc-access.ts';
import { installNotificationRelay } from '../src/sync/notification-relay.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 10, 12);

function setUp({ stored = new Map<string, string>(), hours = 12 } = {}) {
    const clock = { now: START };
    const pending: { at: number; fn: () => void; cleared: boolean }[] = [];
    const refs = { enabled: false, userIds: [] as unknown };
    const settings = { hours };
    const deps: TempAutoAcceptDeps = {
        config: {
            getString: async (key, fallback) => stored.get(key) ?? fallback,
            setString: async (key, value) => {
                stored.set(key, value);
            }
        },
        publish: vi.fn(),
        setEnabled: (enabled) => {
            refs.enabled = enabled;
        },
        setUserIds: (userIds) => {
            refs.userIds = userIds;
        },
        hours: () => settings.hours,
        now: () => clock.now,
        timers: {
            setTimeout: (fn, ms) => {
                const timer = { at: clock.now + ms, fn, cleared: false };
                pending.push(timer);
                return timer;
            },
            clearTimeout: (timer) => {
                (timer as { cleared: boolean }).cleared = true;
            }
        }
    };
    /** Moves the clock and runs the timers that are due. */
    async function advance(ms: number) {
        const target = clock.now + ms;
        for (;;) {
            const due = pending
                .filter((timer) => !timer.cleared && timer.at <= target)
                .toSorted((a, b) => a.at - b.at)[0];
            if (due === undefined) break;
            pending.splice(pending.indexOf(due), 1);
            clock.now = Math.max(clock.now, due.at);
            due.fn();
            // The microtasks a timer starts, without a macrotask per minute of a twelve-hour wait.
            for (let i = 0; i < 20; i++) await Promise.resolve();
        }
        clock.now = target;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const list = createTempAutoAccept(deps);
    return { list, deps, refs, stored, settings, advance, clock, pending };
}

describe('the temporary auto-accept list on the server', () => {
    it('starts off and empty', async () => {
        const { list, refs } = setUp();
        await list.load();
        expect(await list.target.get()).toEqual({ enabled: false, userIds: [], endsAt: null });
        expect(refs).toEqual({ enabled: false, userIds: [] });
    });

    it('drives the refs the notification handler reads, and stores the list with when it was turned on', async () => {
        const { list, refs, stored } = setUp();
        await list.load();
        await list.target.setUserIds(['usr_a', 'usr_a', '', 'usr_b']);
        const state = await list.target.setEnabled(true);
        expect(state).toEqual({ enabled: true, userIds: ['usr_a', 'usr_b'], endsAt: START + 12 * HOUR });
        expect(refs).toEqual({ enabled: true, userIds: ['usr_a', 'usr_b'] });
        expect(JSON.parse(stored.get(TEMP_AUTO_ACCEPT_KEY))).toEqual({
            enabled: true,
            userIds: ['usr_a', 'usr_b'],
            enabledAt: START
        });
    });

    it('refuses arguments that are not a switch or a list of user ids', async () => {
        const { list } = setUp();
        await list.load();
        await expect(list.target.setEnabled('yes')).rejects.toThrow(/true or false/);
        await expect(list.target.setUserIds('usr_a')).rejects.toThrow(/user ids/);
        await expect(list.target.setUserIds([42])).rejects.toThrow(/user ids/);
        await expect(list.target.setUserIds(Array.from({ length: 1001 }, (_, i) => `usr_${i}`))).rejects.toThrow(
            /at most 1000/
        );
    });

    it('keeps the list across a restart', async () => {
        const first = setUp();
        await first.list.load();
        await first.list.target.setUserIds(['usr_a']);
        await first.list.target.setEnabled(true);
        first.list.stop();

        const second = setUp({ stored: first.stored });
        second.clock.now = START + 2 * HOUR;
        await second.list.load();
        expect(await second.list.target.get()).toEqual({
            enabled: true,
            userIds: ['usr_a'],
            endsAt: START + 12 * HOUR
        });
        expect(second.refs).toEqual({ enabled: true, userIds: ['usr_a'] });
    });

    it('switches itself off once its hours have passed', async () => {
        const { list, refs, deps, advance } = setUp();
        await list.load();
        await list.target.setUserIds(['usr_a']);
        await list.target.setEnabled(true);
        vi.mocked(deps.publish).mockClear();
        await advance(12 * HOUR - 1);
        expect(refs.enabled).toBe(true);
        await advance(1);
        expect(refs.enabled).toBe(false);
        expect(await list.target.get()).toEqual({ enabled: false, userIds: ['usr_a'], endsAt: null });
        expect(deps.publish).toHaveBeenCalledWith({ t: 'changed', set: 'tempAutoAccept', by: null });
    });

    it('switches off at load when it ended while the server was down', async () => {
        const stored = new Map([
            [TEMP_AUTO_ACCEPT_KEY, JSON.stringify({ enabled: true, userIds: ['usr_a'], enabledAt: START - 13 * HOUR })]
        ]);
        const { list, refs } = setUp({ stored });
        await list.load();
        expect((await list.target.get()).enabled).toBe(false);
        expect(refs.enabled).toBe(false);
        expect(JSON.parse(stored.get(TEMP_AUTO_ACCEPT_KEY)).enabled).toBe(false);
    });

    it('ends at the new time when the hours setting changes', async () => {
        const { list, refs, settings, advance } = setUp();
        await list.load();
        await list.target.setUserIds(['usr_a']);
        await list.target.setEnabled(true);
        await advance(3 * HOUR);
        settings.hours = 2;
        list.hoursChanged();
        await advance(0);
        expect(refs.enabled).toBe(false);
    });

    it('starts its time again when turned off and on', async () => {
        const { list, advance } = setUp();
        await list.load();
        await list.target.setEnabled(true);
        await advance(5 * HOUR);
        await list.target.setEnabled(false);
        const state = await list.target.setEnabled(true);
        expect(state.endsAt).toBe(START + 5 * HOUR + 12 * HOUR);
    });

    it('publishes each change, naming the client that made it', async () => {
        const { list, deps } = setUp();
        await list.load();
        await runAsRpcClient('client-one', () => list.target.setUserIds(['usr_a']));
        await runAsRpcClient('client-one', () => list.target.setEnabled(true));
        // No change, no message.
        await runAsRpcClient('client-one', () => list.target.setEnabled(true));
        expect(deps.publish).toHaveBeenCalledTimes(2);
        expect(deps.publish).toHaveBeenCalledWith({ t: 'changed', set: 'tempAutoAccept', by: 'client-one' });
    });

    it('keeps both of two changes made at once', async () => {
        const { list, refs } = setUp();
        await list.load();
        const [, enabled] = await Promise.all([list.target.setUserIds(['usr_a']), list.target.setEnabled(true)]);
        expect(enabled).toEqual({ enabled: true, userIds: ['usr_a'], endsAt: START + 12 * HOUR });
        await Promise.all([list.target.setUserIds(['usr_a', 'usr_b']), list.target.setEnabled(true)]);
        expect(await list.target.get()).toMatchObject({ enabled: true, userIds: ['usr_a', 'usr_b'] });
        expect(refs).toEqual({ enabled: true, userIds: ['usr_a', 'usr_b'] });
    });

    it('answers off once its end has passed, even when its timer has not run', async () => {
        const { list, refs, clock } = setUp();
        await list.load();
        await list.target.setUserIds(['usr_a']);
        await list.target.setEnabled(true);
        // A forward clock jump, or a host that slept: no timer has fired.
        clock.now += 13 * HOUR;
        expect(await list.target.get()).toEqual({ enabled: false, userIds: ['usr_a'], endsAt: null });
        expect(refs.enabled).toBe(false);
    });

    it('is off before an automatic reply reads it once its end has passed, even when its timer has not run', async () => {
        const { list, refs, clock, stored } = setUp();
        await list.load();
        await list.target.setUserIds(['usr_a']);
        await list.target.setEnabled(true);
        // A notification arrives after a forward clock jump: the handler reads the refs straight away.
        clock.now += 13 * HOUR;
        let enabledWhenHandled: boolean | undefined;
        const store = {
            handlePipelineNotification: (_args: unknown) => {
                enabledWhenHandled = refs.enabled;
            }
        };
        installNotificationRelay(
            store,
            () => {},
            () => list.settleNow()
        );
        store.handlePipelineNotification({ json: { id: 'not_1', type: 'requestInvite', senderUserId: 'usr_a' } });
        expect(enabledWhenHandled).toBe(false);
        await vi.waitFor(() => expect(JSON.parse(stored.get(TEMP_AUTO_ACCEPT_KEY)).enabled).toBe(false));
    });

    it('leaves a list whose time is not up alone before a reply', async () => {
        const { list, refs, clock } = setUp();
        await list.load();
        await list.target.setEnabled(true);
        clock.now += 11 * HOUR;
        list.settleNow();
        expect(refs.enabled).toBe(true);
        expect(await list.target.get()).toMatchObject({ enabled: true });
    });

    it('looks at the clock at least once a minute while on', async () => {
        const { list, pending } = setUp();
        await list.load();
        await list.target.setEnabled(true);
        const armed = pending.filter((timer) => !timer.cleared);
        expect(armed).toHaveLength(1);
        expect(armed[0].at - START).toBeLessThanOrEqual(60_000);
    });

    it('is out of reach of the config target', async () => {
        expect(checkConfigWrite('setString', TEMP_AUTO_ACCEPT_KEY)).toBe('refuse');
        expect(checkConfigWrite('remove', TEMP_AUTO_ACCEPT_KEY)).toBe('refuse');
        const configRepository = { getString: async () => '{"enabled":true}' };
        expect(await readConfigForClient(configRepository, 'getString', TEMP_AUTO_ACCEPT_KEY, 'fallback')).toBe(
            'fallback'
        );
    });
});
