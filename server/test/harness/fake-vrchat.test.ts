import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { fakeFriend, startFakeVRChat, type FakeVRChat } from './fake-vrchat.ts';

describe('fake VRChat', () => {
    let fake: FakeVRChat;

    afterEach(async () => {
        await fake?.close();
    });

    it('answers a scripted route and records the request', async () => {
        fake = await startFakeVRChat({ routes: { 'GET /worlds/wrld_1': { body: { id: 'wrld_1' } } } });
        const response = await fetch(`${fake.apiBase}/worlds/wrld_1?n=5`, { headers: { 'X-Test': 'yes' } });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ id: 'wrld_1' });
        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0]).toMatchObject({ method: 'GET', path: '/api/1/worlds/wrld_1', query: { n: '5' } });
        expect(fake.requests[0].headers['x-test']).toBe('yes');
    });

    it('answers an unknown route with 404 and lists it as unhandled', async () => {
        fake = await startFakeVRChat();
        const response = await fetch(`${fake.apiBase}/nothing/here`, { method: 'POST', body: '{"a":1}' });

        expect(response.status).toBe(404);
        expect((await response.json()).error.status_code).toBe(404);
        expect(fake.unhandled.map((r) => `${r.method} ${r.path} ${r.body}`)).toEqual([
            'POST /api/1/nothing/here {"a":1}'
        ]);
    });

    it('takes start-up routes written with or without /api/1, and they replace the defaults', async () => {
        fake = await startFakeVRChat({
            routes: {
                'GET /api/1/auth/user': { status: 418, body: {} },
                'get /worlds/wrld_2': { body: { id: 'wrld_2' } }
            }
        });

        expect((await fetch(`${fake.apiBase}/auth/user`)).status).toBe(418);
        expect(await (await fetch(`${fake.apiBase}/worlds/wrld_2`)).json()).toEqual({ id: 'wrld_2' });
        expect(fake.unhandled).toEqual([]);
    });

    it('a route set later replaces the default', async () => {
        fake = await startFakeVRChat();
        fake.setRoute('GET /api/1/config', { status: 503, body: { down: true } });

        expect((await fetch(`${fake.apiBase}/config`)).status).toBe(503);
    });

    it('logs in with Basic auth, sets the auth cookie, and then accepts the cookie alone', async () => {
        fake = await startFakeVRChat();
        const basic = Buffer.from(`${fake.account.username}:${fake.account.password}`).toString('base64');
        const login = await fetch(`${fake.apiBase}/auth/user`, { headers: { Authorization: `Basic ${basic}` } });

        expect(login.status).toBe(200);
        expect((await login.json()).id).toBe(fake.account.id);
        const cookie = login.headers.getSetCookie()[0].split(';')[0];
        expect(cookie).toMatch(/^auth=/);

        const again = await fetch(`${fake.apiBase}/auth/user`, { headers: { Cookie: cookie } });
        expect(again.status).toBe(200);
        const token = await fetch(`${fake.apiBase}/auth`, { headers: { Cookie: cookie } });
        expect((await token.json()).token).toBeTruthy();
    });

    it('refuses a wrong password and a request with no credentials', async () => {
        fake = await startFakeVRChat();
        const basic = Buffer.from(`${fake.account.username}:wrong`).toString('base64');

        expect(
            (await fetch(`${fake.apiBase}/auth/user`, { headers: { Authorization: `Basic ${basic}` } })).status
        ).toBe(401);
        expect((await fetch(`${fake.apiBase}/auth/user`)).status).toBe(401);
        expect((await fetch(`${fake.apiBase}/auth`)).status).toBe(401);
    });

    it('pushFrame reaches a pipeline socket, with content as a JSON string as VRChat sends it', async () => {
        fake = await startFakeVRChat();
        const socket = new WebSocket(`${fake.wsBase}/?auth=token`);
        const received = new Promise<string>((resolve) => socket.once('message', (data) => resolve(String(data))));
        await fake.waitForSocket(5_000);

        expect(fake.pushFrame({ type: 'friend-online', content: { userId: 'usr_x' } })).toBe(1);
        const frame = JSON.parse(await received);
        expect(frame.type).toBe('friend-online');
        expect(JSON.parse(frame.content)).toEqual({ userId: 'usr_x' });
        expect(fake.requests.at(-1)).toMatchObject({ method: 'UPGRADE', query: { auth: 'token' } });
        socket.close();
    });

    it('answers the friend list by page and state, each friend, and the current user with their ids', async () => {
        const online = [1, 2, 3].map((n) => fakeFriend(n));
        const offline = fakeFriend(4, { state: 'offline', location: 'offline' });
        fake = await startFakeVRChat({ friends: [...online, offline] });
        const login = await fetch(`${fake.apiBase}/auth/user`, {
            headers: { Authorization: `Basic ${btoa(`${fake.account.username}:${fake.account.password}`)}` }
        });
        const cookie = login.headers.getSetCookie()[0].split(';')[0];
        const get = async (path: string) =>
            (await fetch(`${fake.apiBase}${path}`, { headers: { Cookie: cookie } })).json();

        expect((await login.json()).onlineFriends).toEqual(online.map((f) => f.id));
        expect((await get('/auth/user/friends?offline=false&n=2&offset=0')).map((f) => f.id)).toEqual([
            online[0].id,
            online[1].id
        ]);
        expect((await get('/auth/user/friends?offline=false&n=2&offset=2')).map((f) => f.id)).toEqual([online[2].id]);
        expect((await get('/auth/user/friends?offline=true&n=50&offset=0')).map((f) => f.id)).toEqual([offline.id]);

        const added = fakeFriend(5);
        fake.addFriend(added);
        fake.updateFriend(added.id, { bio: 'changed' });
        expect(await get(`/users/${added.id}`)).toMatchObject({ id: added.id, bio: 'changed' });
        expect(await get(`/user/${added.id}/friendStatus`)).toMatchObject({ isFriend: true });
    });

    it('dropSockets cuts every pipeline socket', async () => {
        fake = await startFakeVRChat();
        const socket = new WebSocket(`${fake.wsBase}/?auth=token`);
        const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
        await fake.waitForSocket(5_000);

        expect(fake.dropSockets()).toBe(1);
        expect(await closed).toBe(1006);
    });

    it('refuses a proxied request for another host and lists it', async () => {
        fake = await startFakeVRChat();
        const { request } = await import('node:http');
        const status = await new Promise<number>((resolve, reject) => {
            const port = Number(new URL(fake.origin).port);
            const req = request({ host: '127.0.0.1', port, method: 'GET', path: 'http://example.com/x' }, (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
            });
            req.once('error', reject);
            req.end();
        });

        expect(status).toBe(502);
        expect(fake.offLoopback).toEqual(['GET http://example.com/x']);
        expect(fake.requests).toHaveLength(0);
    });
});
