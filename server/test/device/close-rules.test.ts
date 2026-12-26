/**
 * The rules that close a session its device cannot close itself: each fires
 * only on evidence of play ending or moving elsewhere, and a world change
 * while the device is cut off closes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CloseRules, presenceOf, sessionCloseMinutes, type AccountPresence } from '../../src/device/close-rules.ts';
import { DETACH_AFTER_MS } from '../../src/device/session.ts';
import { batch, hello, scratchChannel, stateEvent } from './fixtures.ts';

const MINUTES = 10;
const N = MINUTES * 60_000;

describe('close rules', () => {
    let scratch: Awaited<ReturnType<typeof scratchChannel>>;
    let now: number;
    let presence: AccountPresence | null;
    let rules: CloseRules;
    /** How many times the rules have read the account's presence: once at the start of each check. */
    let presenceRead: number;

    beforeEach(async () => {
        now = Date.UTC(2026, 11, 10, 12, 0, 0);
        presence = { offline: false, platform: 'standalonewindows' };
        presenceRead = 0;
        scratch = await scratchChannel({ now: () => now, sessionMinor: '1.0' });
        rules = new CloseRules({
            registry: scratch.channel.registry,
            sessions: scratch.channel.sessions,
            close: (id, close, stillApplies) => scratch.channel.closeSession(id, close, stillApplies),
            presence: () => {
                presenceRead++;
                return presence;
            },
            now: () => now,
            closeAfterMs: N
        });
    });

    afterEach(async () => {
        rules.stop();
        await scratch.close();
    });

    async function playing() {
        const device = hello({ name: 'PC' });
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)], { gameRunning: true }));
        return device;
    }

    const holder = () => scratch.channel.seat.holder()?.id ?? null;

    it('closes a detached session once VRChat shows the account offline, at the server’s time', async () => {
        const device = await playing();
        presence = { offline: true, platform: null };
        expect(await rules.check()).toEqual([]);
        now += DETACH_AFTER_MS;
        expect(await rules.check()).toEqual([
            {
                deviceId: device.deviceId,
                close: { why: 'VRChat shows the account offline', at: new Date(now).toJSON(), seen: 'server' }
            }
        ]);
        expect(holder()).toBeNull();
    });

    it('closes a detached session when another device reports its game running, at that device’s time', async () => {
        const device = await playing();
        now += DETACH_AFTER_MS;
        const other = hello({ name: 'Laptop', gameRunning: true });
        await scratch.channel.hello(other);
        await scratch.channel.events(
            batch(other, 1, [stateEvent(1, true, '2026-12-10T12:00:30.000Z')], { gameRunning: true })
        );
        const [closed] = await rules.check();
        expect(closed).toEqual({
            deviceId: device.deviceId,
            close: { why: 'the game is running on Laptop', at: '2026-12-10T12:00:30.000Z', seen: 'unwatched' }
        });
    });

    it('does not close an attached session because another device plays', async () => {
        await playing();
        const other = hello({ gameRunning: true });
        await scratch.channel.hello(other);
        expect(await rules.check()).toEqual([]);
    });

    it('closes a detached session after N minutes on a phone or standalone headset', async () => {
        await playing();
        now += DETACH_AFTER_MS;
        presence = { offline: false, platform: 'android' };
        expect(await rules.check()).toEqual([]);
        now += N - 1;
        expect(await rules.check()).toEqual([]);
        now += 1;
        expect((await rules.check())[0].close.why).toBe('VRChat shows the account on another platform');
        expect(holder()).toBeNull();
    });

    it('starts the N minutes again when the account leaves the other platform', async () => {
        await playing();
        now += DETACH_AFTER_MS;
        presence = { offline: false, platform: 'ios' };
        await rules.check();
        now += N / 2;
        presence = { offline: false, platform: 'standalonewindows' };
        await rules.check();
        presence = { offline: false, platform: 'ios' };
        now += N / 2;
        expect(await rules.check()).toEqual([]);
    });

    it('closes an attached session whose game VRChat does not see for N minutes', async () => {
        const device = await playing();
        presence = { offline: true, platform: null };
        await rules.check();
        now += N;
        // Keep the device attached.
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect((await rules.check())[0].close.why).toBe('VRChat does not see the game the device reports');
    });

    it('closes nothing while the account stays online on PC, however long the device is cut off', async () => {
        await playing();
        now += DETACH_AFTER_MS;
        presence = { offline: false, platform: 'standalonewindows' };
        await rules.check();
        now += 60 * 60_000;
        expect(await rules.check()).toEqual([]);
        expect(holder()).not.toBeNull();
    });

    // The close waits for the device's turn, and a batch already queued there is contact: by the time the close runs
    // the rule no longer holds. Passing proves the rules' own re-check at the turn, not a predicate the test supplies.
    it('does not close a session whose device came back before its turn', async () => {
        const device = await playing();
        now += DETACH_AFTER_MS;
        presence = { offline: true, platform: null };
        // Something else holds the device's turn; the device's keep-alive batch waits behind it, its contact unrecorded.
        const turn = Promise.withResolvers<void>();
        const held = scratch.channel.inTurn(device.deviceId, () => turn.promise);
        const keepAlive = scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        // The rule holds when checked: the session is detached and the account offline. Its close queues behind both.
        expect(scratch.channel.sessions.stateOf(scratch.channel.registry.get(device.deviceId))).toBe('detached');
        const checked = rules.check();
        await vi.waitFor(() => expect(presenceRead).toBeGreaterThan(0));
        turn.resolve();
        await held;
        expect((await keepAlive).body).toEqual({ acked: 1 });
        expect(await checked).toEqual([]);
        expect(holder()).toBe(device.deviceId);
        expect(scratch.channel.sessions.stateOf(scratch.channel.registry.get(device.deviceId))).toBe('running');
    });

    it('does not close a session whose account came back online before its turn', async () => {
        const device = await playing();
        now += DETACH_AFTER_MS;
        presence = { offline: true, platform: null };
        const turn = Promise.withResolvers<void>();
        const held = scratch.channel.inTurn(device.deviceId, () => turn.promise);
        const checked = rules.check();
        await vi.waitFor(() => expect(presenceRead).toBeGreaterThan(0));
        // The device stays silent, but VRChat shows the account online again while the close waits.
        presence = { offline: false, platform: 'standalonewindows' };
        turn.resolve();
        await held;
        expect(await checked).toEqual([]);
        expect(holder()).toBe(device.deviceId);
    });

    it('gives a session its full N minutes, however long the account showed offline before its game started', async () => {
        presence = { offline: true, platform: null };
        // Offline with no session open, long enough to have run out the grace period.
        await rules.check();
        now += N;
        const device = await playing();
        expect(await rules.check()).toEqual([]);
        now += N - 1;
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect(await rules.check()).toEqual([]);
        now += 1;
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect((await rules.check())[0].close.why).toBe('VRChat does not see the game the device reports');
    });

    it('stamps a close at the server’s time when the other device’s state time is from an earlier game', async () => {
        const device = await playing();
        now += DETACH_AFTER_MS;
        const other = hello({ name: 'Laptop', gameRunning: true });
        await scratch.channel.hello(other);
        // Waits for the seat; its replayed state event is yesterday's game.
        await scratch.channel.events(
            batch(other, 1, [stateEvent(1, true, '2026-12-09T20:00:00.000Z')], { gameRunning: true })
        );
        expect(await rules.check()).toEqual([
            {
                deviceId: device.deviceId,
                close: { why: 'the game is running on Laptop', at: new Date(now).toJSON(), seen: 'server' }
            }
        ]);
    });

    it('reads the account’s presence from upstream’s current user', () => {
        expect(presenceOf(null)).toBeNull();
        expect(presenceOf({ id: 'usr_me', $locationTag: 'offline', presence: { platform: '' } })).toEqual({
            offline: true,
            platform: ''
        });
        expect(presenceOf({ id: 'usr_me', $locationTag: 'wrld_a:1', presence: { platform: 'android' } })).toEqual({
            offline: false,
            platform: 'android'
        });
    });

    it('does not take the account’s own `state` for offline', () => {
        expect(presenceOf({ id: 'usr_me', state: 'offline', $locationTag: 'wrld_a:1' })?.offline).toBe(false);
    });

    it('takes N from the environment', () => {
        expect(sessionCloseMinutes({})).toBe(MINUTES);
        expect(sessionCloseMinutes({ VRCX_SESSION_CLOSE_MINUTES: '3' })).toBe(3);
        expect(sessionCloseMinutes({ VRCX_SESSION_CLOSE_MINUTES: 'soon' })).toBe(MINUTES);
    });

    it('does not let a keep-alive reopen a session a rule closed', async () => {
        const device = hello({ name: 'PC', gameRunning: true });
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [stateEvent(1, true)], { gameRunning: true }));
        presence = { offline: true, platform: null };
        await rules.check();
        now += N;
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect((await rules.check())[0].close.why).toBe('VRChat does not see the game the device reports');
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect(holder()).toBeNull();
        // A new hello and its initial event still can.
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 2, [], { gameRunning: true }));
        expect(holder()).toBe(device.deviceId);
    });

    it('does not let a keep-alive take back a released seat', async () => {
        const device = hello({ gameRunning: true });
        await scratch.channel.hello(device);
        await scratch.channel.events(batch(device, 1, [], { gameRunning: true }));
        expect(holder()).toBe(device.deviceId);
        await scratch.channel.releaseSeat(device.deviceId);
        await scratch.channel.events(batch(device, 1, [], { gameRunning: true }));
        expect(holder()).toBeNull();
    });

    it('takes no account of another device that reported its game running and then went quiet', async () => {
        const other = hello({ name: 'Laptop', gameRunning: true });
        await scratch.channel.hello(other);
        now += DETACH_AFTER_MS;
        await playing();
        now += DETACH_AFTER_MS;
        expect(await rules.check()).toEqual([]);
    });
});
