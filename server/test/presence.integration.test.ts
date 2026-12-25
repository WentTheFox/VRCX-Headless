/**
 * The presence stream against the real `serve`: a location the fake VRChat
 * sends over its pipeline reaches an API client, with the world and instance
 * the server looked up for it (`src/presence-watch.ts`).
 */
import { expect, it } from 'vitest';

import { generateTotpCode } from '../src/totp.ts';
import { rawRequest } from './harness/index.ts';
import { currentUserBody, DEFAULT_ACCOUNT } from './harness/fake-vrchat.ts';
import { scenarioServer, waitForSignedIn } from './scenarios/setup.ts';

const WORLD_ID = 'wrld_00000000-0000-4000-8000-000000000001';
const INSTANCE_ID = '12345~region(eu)';
const LOCATION = `${WORLD_ID}:${INSTANCE_ID}`;

const world = scenarioServer({
    env: { VRCX_API_ENABLED: '1' },
    fake: {
        routes: {
            [`PUT /users/${DEFAULT_ACCOUNT.id}`]: {
                body: { ...currentUserBody(DEFAULT_ACCOUNT), status: 'busy', statusDescription: 'From outside' }
            },
            [`GET /worlds/${WORLD_ID}`]: {
                body: { id: WORLD_ID, name: 'Example World', capacity: 40, recommendedCapacity: 20, tags: [] }
            },
            [`GET /instances/${LOCATION}`]: { body: { id: LOCATION, location: LOCATION, userCount: 7 } }
        }
    }
});

it('streams the world the account moves to', async () => {
    const { server, fake } = await world.get();
    await waitForSignedIn(await world.client(server));
    await fake.waitForSocket();

    const json = { 'Content-Type': 'application/json' };
    const login = await rawRequest(server.origin, 'POST', '/api/login', {
        headers: json,
        body: { code: generateTotpCode(server.totpSecret) }
    });
    const minted = await rawRequest(server.origin, 'POST', '/api/keys', {
        headers: { ...json, Authorization: `Bearer ${JSON.parse(login.body).token}` },
        body: { name: 'test', scopes: ['presence:read', 'status:write'] }
    });
    const headers = { Authorization: `Bearer ${JSON.parse(minted.body).key}` };

    const abort = new AbortController();
    const response = await fetch(`${server.origin}/api/v1/presence/stream`, { headers, signal: abort.signal });
    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    /** Reads until a snapshot satisfies `wanted`. */
    async function until(wanted: (snapshot: any) => boolean): Promise<any> {
        for (;;) {
            const found = text
                .split('\n\n')
                .slice(0, -1)
                .filter((block) => block.startsWith('data: '))
                .map((block) => JSON.parse(block.slice(6)))
                .find(wanted);
            if (found) {
                return found;
            }
            const { done, value } = await reader.read();
            expect(done).toBe(false);
            text += decoder.decode(value, { stream: true });
        }
    }

    try {
        await until((snapshot) => snapshot.state === 'offline');
        fake.pushFrame({
            type: 'user-location',
            content: { userId: fake.account.id, location: LOCATION, travelingToLocation: '' }
        });
        const arrived = await until((snapshot) => snapshot.world?.name && snapshot.instance.playerCount !== null);
        expect(arrived).toMatchObject({
            state: 'in_world',
            user: { id: fake.account.id, displayName: fake.account.displayName },
            world: { id: WORLD_ID, name: 'Example World', capacity: 40, recommendedCapacity: 20 },
            instance: { id: '12345', type: 'public', region: 'eu', playerCount: 7, playerCountSource: 'api' }
        });

        const changed = await fetch(`${server.origin}/api/v1/presence/status`, {
            method: 'PUT',
            headers: { ...headers, ...json },
            body: JSON.stringify({ status: 'busy', statusDescription: 'From outside' })
        });
        expect(await changed.json()).toEqual({ ok: true, changed: true });
        await until(
            (snapshot) => snapshot.user?.status === 'busy' && snapshot.user.statusDescription === 'From outside'
        );
    } finally {
        abort.abort();
    }
});
