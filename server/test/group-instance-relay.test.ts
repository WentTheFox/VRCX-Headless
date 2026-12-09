/**
 * `server/src/group-instance-relay.ts`'s `WebApiShim.Execute` wrap: relays
 * only successful `users/{id}/instances/groups` responses, parsed, and
 * leaves every other call (unrelated URL, or a failed one) untouched.
 */
import { describe, expect, it, vi } from 'vitest';

import { groupInstanceRelay, installGroupInstanceRelay } from '../src/group-instance-relay.ts';

function fakeWebApi(execute: (options: any) => Promise<{ Item1: number; Item2: string }>) {
    return { Execute: execute };
}

describe('installGroupInstanceRelay', () => {
    it('emits the parsed body for a successful group-instances call', async () => {
        const payload = { instances: [{ id: 'wrld_1' }], fetchedAt: 'now' };
        const webApi = fakeWebApi(async () => ({
            Item1: 200,
            Item2: JSON.stringify(payload)
        }));
        installGroupInstanceRelay(webApi as any);

        const seen = vi.fn();
        groupInstanceRelay.once('update', seen);

        await webApi.Execute({
            url: 'https://api.vrchat.cloud/api/1/users/usr_1/instances/groups'
        });

        expect(seen).toHaveBeenCalledWith(payload);
    });

    it('does not emit for an unrelated URL', async () => {
        const webApi = fakeWebApi(async () => ({
            Item1: 200,
            Item2: JSON.stringify({ ok: true })
        }));
        installGroupInstanceRelay(webApi as any);

        const seen = vi.fn();
        groupInstanceRelay.once('update', seen);

        await webApi.Execute({
            url: 'https://api.vrchat.cloud/api/1/auth/user'
        });

        expect(seen).not.toHaveBeenCalled();
    });

    it('does not emit for a failed call to the same endpoint', async () => {
        const webApi = fakeWebApi(async () => ({
            Item1: -1,
            Item2: 'boom'
        }));
        installGroupInstanceRelay(webApi as any);

        const seen = vi.fn();
        groupInstanceRelay.once('update', seen);

        await webApi.Execute({
            url: 'https://api.vrchat.cloud/api/1/users/usr_1/instances/groups'
        });

        expect(seen).not.toHaveBeenCalled();
    });

    it('does not throw and does not emit on a malformed body', async () => {
        const webApi = fakeWebApi(async () => ({
            Item1: 200,
            Item2: 'not json'
        }));
        installGroupInstanceRelay(webApi as any);

        const seen = vi.fn();
        groupInstanceRelay.once('update', seen);

        await expect(
            webApi.Execute({
                url: 'https://api.vrchat.cloud/api/1/users/usr_1/instances/groups'
            })
        ).resolves.toEqual({ Item1: 200, Item2: 'not json' });
        expect(seen).not.toHaveBeenCalled();
    });

    it("passes a client's RPC policy, and any other argument, through to Execute", async () => {
        const execute = vi.fn(async (..._args: unknown[]) => ({ Item1: 200, Item2: '{}' }));
        const webApi = { Execute: execute };
        installGroupInstanceRelay(webApi as any);
        const policy = { checkUrl: () => null, substitutePassword: async () => null };

        await (webApi.Execute as any)({ url: 'https://api.vrchat.cloud/api/1/auth/user' }, policy, 'extra');

        expect(execute).toHaveBeenCalledWith({ url: 'https://api.vrchat.cloud/api/1/auth/user' }, policy, 'extra');
    });

    it('is idempotent — wrapping twice does not double-emit', async () => {
        const payload = { instances: [] };
        const webApi = fakeWebApi(async () => ({
            Item1: 200,
            Item2: JSON.stringify(payload)
        }));
        installGroupInstanceRelay(webApi as any);
        installGroupInstanceRelay(webApi as any);

        const seen = vi.fn();
        groupInstanceRelay.once('update', seen);

        await webApi.Execute({
            url: 'https://api.vrchat.cloud/api/1/users/usr_1/instances/groups'
        });

        expect(seen).toHaveBeenCalledTimes(1);
    });
});
