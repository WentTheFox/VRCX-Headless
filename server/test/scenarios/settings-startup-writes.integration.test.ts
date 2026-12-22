/**
 * A client that starts and loads its settings writes no config key unless a
 * person changes something, apart from upstream's init-time writes listed
 * below. Settings will be applied on the server from the config writes it
 * commits, so an unlisted start-up write would change the server's store
 * fields, raise a key's version and reach every other client each time any
 * client starts.
 *
 * Two web clients start one after the other against a database holding the
 * old forms the one-off migrations look for. The first makes those
 * migrations; the second, starting from what the first left, makes none.
 * Every other start-up write must store the value already stored, so once
 * equal writes are dropped it changes nothing.
 */
import { expect, test } from 'vitest';

import { sharedFeedFiltersDefaults } from '../../../vrcx-patched/src/shared/constants/feedFilters.js';
import type { HeadlessClient } from '../harness/headless-client/index.ts';
import type { PageRpcCall } from '../harness/headless-client/main.ts';
import { queryDatabase, scenarioServer, settle, waitForSignedIn } from './setup.ts';

const world = scenarioServer();

const CONFIG_WRITES = new Set(['setString', 'setBool', 'setInt', 'setFloat', 'remove']);

/**
 * - `unchanged`: rewritten at every start with the stored value (or, for a remove, a key that is not stored);
 * - `once`: a one-off migration of an old stored form;
 * - `process`: each process writes its own value (its version or build), so the value can differ between processes; not a
 *   setting, never applied;
 * - `account`: the signed-in account's data, which the server keeps or merges and does not publish.
 */
type WriteKind = 'unchanged' | 'once' | 'process' | 'account';

/** Upstream's init-time writes, by lowercased key or key prefix, with where they come from. */
const INIT_TIME_WRITES: { key: string; prefix?: boolean; kind: WriteKind; from: string }[] = [
    { key: 'vrcx_tablepagesize', kind: 'unchanged', from: 'appearance initialiser, setTablePageSize at every start' },
    { key: 'vrcx_navwidth', kind: 'unchanged', from: 'appearance initialiser removes the old key at every start' },
    { key: 'vrcx_trustcolor', kind: 'once', from: 'appearance initialiser resets a non-default value' },
    { key: 'sharedfeedfilters', kind: 'once', from: 'notifications initialiser adds the alarm section' },
    { key: 'vrcx_queuereadyalarm', kind: 'once', from: 'removed by the same migration' },
    { key: 'vrcx_tabledensity', kind: 'once', from: 'appearance initialiser, when unset (from VRCX_compactTableMode)' },
    { key: 'vrcx_fontfamily', kind: 'once', from: 'appearance initialiser, when the stored name is not a known font' },
    { key: 'vrcx_closetotray', kind: 'once', from: 'general initialiser moves the old config copy to VRCXStorage' },
    { key: 'orderfriendgroup', prefix: true, kind: 'once', from: 'old sidebar sort keys, merged and removed' },
    { key: 'orderfriendsgroupstatus', kind: 'once', from: 'old sidebar sort keys, merged and removed' },
    { key: 'vrcx_sidebarsortmethods', kind: 'once', from: 'written by the merge of the old sidebar sort keys' },
    { key: 'vrcx_id', kind: 'once', from: 'updater init writes an install id when none is stored' },
    {
        key: 'vrcx_avatarremotedatabaseprovider',
        kind: 'once',
        from: 'avatar provider init moves the old key into the list'
    },
    { key: 'vrcx_avatarremotedatabaseproviderlist', kind: 'once', from: 'written by the same move' },
    { key: 'vrcx_photonlobbytimeoutthreshold', kind: 'unchanged', from: 'photon store init, through its setter' },
    { key: 'vrcx_photonoverlaymessagetimeout', kind: 'unchanged', from: 'photon store init, through its setter' },
    { key: 'vrcx_feedtablefilters', kind: 'unchanged', from: 'feed table lookup at sign-in' },
    { key: 'vrcx_feedtablevipfilter', kind: 'unchanged', from: 'feed table lookup at sign-in' },
    { key: 'vrcx_feedtableexcludedusers', kind: 'unchanged', from: 'feed table lookup at sign-in' },
    { key: 'lastuserloggedin', kind: 'unchanged', from: 'sign-in' },
    { key: 'vrcx_branch', kind: 'process', from: "updater init, from the process's own version" },
    { key: 'vrcx_lastvrcxversion', kind: 'process', from: "updater init, the process's own version once seen" },
    { key: 'savedcredentials', kind: 'account', from: 'sign-in; the server merges it into its copy' },
    { key: 'vrcx_currentusergroups_', prefix: true, kind: 'account', from: "the account's groups, fetched at sign-in" }
];

function listed(key: string) {
    const normalized = key.toLowerCase();
    return INIT_TIME_WRITES.find((entry) =>
        entry.prefix ? normalized.startsWith(entry.key) : normalized === entry.key
    );
}

/** Every stored config value, by lowercased key. */
function storedConfig(server): Map<string, string> {
    const rows = queryDatabase(server, 'SELECT key, value FROM configs');
    return new Map(rows.map((row) => [String(row.key).replace(/^config:/, ''), row.value]));
}

async function configWrites(client: HeadlessClient): Promise<PageRpcCall[]> {
    return (await client.rpcCalls()).filter((call) => call.target === 'config' && CONFIG_WRITES.has(call.method));
}

/** Signed in, friends loaded, and the notifications initialiser's migration has run. */
async function startClient(server): Promise<HeadlessClient> {
    const client = await world.headless(server);
    await client.waitForState('watchState.isFriendsLoaded', (value) => value === true, 120_000);
    await client.waitForState('stores.notificationsSettings.sharedFeedFilters', (value) => Boolean(value?.alarm));
    // Upstream defers some start-up work by a few seconds (the TTS voice list after 5 s).
    await settle(6_000);
    return client;
}

function describeWrite(call: PageRpcCall): string {
    return `${call.method}(${call.args.map((arg) => JSON.stringify(arg)?.slice(0, 80)).join(', ')})`;
}

/** The writes that are not on the list, or that change a value they should leave as it is. */
function unexpectedWrites(writes: PageRpcCall[], before: Map<string, string>, allowOnce: boolean): string[] {
    const problems: string[] = [];
    for (const call of writes) {
        const [key, value] = call.args as [string, string | number | boolean];
        const entry = listed(key);
        if (!entry) {
            problems.push(`not an init-time write: ${describeWrite(call)}`);
        } else if (entry.kind === 'once' && !allowOnce) {
            problems.push(`a one-off migration ran again: ${describeWrite(call)}`);
        } else if (entry.kind === 'unchanged') {
            const stored = before.get(key.toLowerCase());
            const same = call.method === 'remove' ? stored === undefined : stored === String(value);
            if (!same) {
                problems.push(`changes the stored value ${JSON.stringify(stored)}: ${describeWrite(call)}`);
            }
        }
    }
    return problems;
}

test('a starting client writes only the listed init-time config keys', async () => {
    const { server } = await world.get();
    const owner = await world.client(server);
    await waitForSignedIn(owner);
    // The old stored forms the one-off migrations rewrite: filters without the alarm section, the alarm
    // key they absorb, a trust colour other than the defaults, no table density, an unknown font, the old
    // close-to-tray copy, the old sidebar sort keys, no install id and the old single avatar provider.
    const { alarm: _alarm, ...filters } = structuredClone(sharedFeedFiltersDefaults);
    const seed: [string, unknown[]][] = [
        ['setString', ['sharedFeedFilters', JSON.stringify(filters)]],
        ['setBool', ['VRCX_queueReadyAlarm', true]],
        ['setString', ['VRCX_trustColor', JSON.stringify({ untrusted: '#123456' })]],
        ['remove', ['VRCX_tableDensity']],
        ['setString', ['VRCX_fontFamily', 'no-such-font']],
        ['setBool', ['VRCX_CloseToTray', true]],
        ['setBool', ['orderFriendGroupPrivate', true]],
        ['setBool', ['orderFriendsGroupStatus', true]],
        ['setBool', ['orderFriendGroupGPS', true]],
        ['setBool', ['orderFriendGroup0', true]],
        ['remove', ['VRCX_id']],
        ['setString', ['VRCX_avatarRemoteDatabaseProvider', 'https://avatars.invalid/search']]
    ];
    for (const [method, args] of seed) {
        // A whole-value key's write names the version it was read at.
        const { version } = await owner.rpc('config', 'getString', [args[0], null]);
        await owner.rpc('config', method, args, { base: version });
    }

    const beforeFirst = storedConfig(server);
    const first = await startClient(server);
    const firstWrites = await configWrites(first);
    expect(unexpectedWrites(firstWrites, beforeFirst, true)).toEqual([]);
    // Every one-off migration on the list ran, so each entry is needed: without it the scenario fails.
    const notRun = INIT_TIME_WRITES.filter(
        (entry) => entry.kind === 'once' && !firstWrites.some((call) => listed(call.args[0] as string) === entry)
    ).map((entry) => entry.key);
    expect(notRun).toEqual([]);
    const after = storedConfig(server);
    expect(JSON.parse(after.get('sharedfeedfilters')).alarm['group.queueReady']).toBe('On');
    expect(after.has('vrcx_queuereadyalarm')).toBe(false);

    const second = await startClient(server);
    expect(unexpectedWrites(await configWrites(second), after, false)).toEqual([]);
});

test('a setting changed in one web client applies live in the other, with no echo and no reload prompt', async () => {
    const { server } = await world.get();
    // Two web clients: the desktop headless client's RPCs are not recorded.
    const changer = await startClient(server);
    const other = await startClient(server);
    const field = 'stores.generalSettings.autoAcceptInviteRequests';
    const next = (await other.getState(field)) === 'All' ? 'Off' : 'All';
    const writesBefore = (await configWrites(other)).length;

    await changer.callAction('generalSettings', 'setAutoAcceptInviteRequests', [next]);
    await other.waitForState(field, (value) => value === next, 30_000);
    await settle(1_000);
    expect(await configWrites(other)).toHaveLength(writesBefore);
    const prompts = (await other.getRecords()).filter((record) => record.text?.includes('changed in another'));
    expect(prompts).toEqual([]);
});
