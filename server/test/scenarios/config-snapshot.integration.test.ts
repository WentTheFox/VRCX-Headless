/**
 * A client reads its settings from one snapshot: at start it makes one
 * `config.snapshot` call and reads no key over RPC but the saved logins, and
 * a resync takes the snapshot again. Another client's change reaches it
 * through a `config` message and survives the resync, and a change then
 * removal made while it was away reads as missing afterwards.
 */
import { expect, test } from 'vitest';

import type { ScriptedClient } from '../harness/index.ts';
import { waitFor } from '../harness/index.ts';
import { scenarioServer, settle, syncWhenReady } from './setup.ts';
import { asText } from '../../../shared/protocol/text.ts';

const world = scenarioServer();

const GETTERS = new Set(['getString', 'getBool', 'getInt', 'getFloat', 'getObject', 'getArray']);

/** Past the replay limit, so the app's reconnect cannot resume and resyncs instead. */
const BULK = 'x'.repeat(256 * 1024);

async function publishPastReplayLimit(client: ScriptedClient, fake: { pushFrame: (frame: string) => number }) {
    const watching = await syncWhenReady(client);
    let last = '';
    for (let i = 0; i < 24; i++) {
        last = JSON.stringify({ type: 'see-notification', content: JSON.stringify(`${BULK}${i}`) });
        fake.pushFrame(last);
    }
    await watching.waitForMessage('vrc', (message) => message.raw === last, 30_000);
    await watching.close();
}

test('a client reads its settings from the snapshot, and takes it again on a resync', async () => {
    const { server, fake } = await world.get();
    const writer = await world.client(server);
    await writer.rpc('config', 'setString', ['VRCX_scenarioSnapshotGone', 'here']);

    const app = await world.headless(server);
    await app.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    await app.waitForState('sync.link.state', (value) => value === 'connected', 60_000);
    await settle(1_000);
    const read = (key: string) => app.callFunction('configRepository.getString', [key, 'missing']);
    expect(await read('VRCX_scenarioSnapshotGone')).toBe('here');

    // One snapshot per start or resync, and no key read on its own but the saved logins.
    const configCalls = (await app.rpcCalls()).filter((call) => call.target === 'config');
    const resyncs = await app.getState('sync.resyncs');
    expect(configCalls.filter((call) => call.method === 'snapshot')).toHaveLength(1 + resyncs);
    const perKey = configCalls.filter((call) => GETTERS.has(call.method)).map((call) => asText(call.args[0]));
    expect(perKey.filter((key) => key.toLowerCase() !== 'savedcredentials')).toEqual([]);

    // Another client's change arrives as a message, without a read.
    await writer.rpc('config', 'setString', ['VRCX_scenarioSnapshotRelay', 'from the writer']);
    await waitFor(async () => (await read('VRCX_scenarioSnapshotRelay')) === 'from the writer', 15_000);

    // Away past the replay limit: a change, then a removal, of a key the app holds.
    await app.syncControl('block');
    await app.syncControl('drop');
    await writer.rpc('config', 'setString', ['VRCX_scenarioSnapshotGone', 'changed']);
    await writer.rpc('config', 'remove', ['VRCX_scenarioSnapshotGone']);
    await publishPastReplayLimit(await world.client(server), fake);
    await waitFor(async () => (await app.getState('sync.link.state')) === 'reconnecting', 10_000);
    await app.syncControl('unblock');
    await app.waitForState('sync.resyncs', (value) => value === resyncs + 1, 60_000);

    expect(await read('VRCX_scenarioSnapshotGone')).toBe('missing');
    expect(await read('VRCX_scenarioSnapshotRelay')).toBe('from the writer');
    const after = (await app.rpcCalls()).filter((call) => call.target === 'config');
    expect(after.filter((call) => call.method === 'snapshot')).toHaveLength(2 + resyncs);
    expect(
        after.filter((call) => GETTERS.has(call.method) && asText(call.args[0]).startsWith('VRCX_scenario'))
    ).toEqual([]);
});
