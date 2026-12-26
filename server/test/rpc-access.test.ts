/**
 * The access rules of `server/src/rpc-access.ts` as tables, and a scan that
 * holds the server's own config writes to them: every key the server writes
 * is either server-only or deliberately shared with clients.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { log } from '../src/log.ts';
import {
    AUTH_ROUTE_REFUSAL,
    buildExecutePolicy,
    checkConfigWrite,
    isAuthRoute,
    isLocalAuthRequest,
    isMethodAllowed,
    readConfigForClient,
    SCHEME_REFUSAL,
    SERVER_ONLY_CONFIG_KEYS,
    warnPrimaryPasswordStored
} from '../src/rpc-access.ts';
import { PASSWORD_PLACEHOLDER } from '../src/saved-credentials.ts';
import { asText } from '../../shared/protocol/text.ts';

/**
 * Keys the server writes that clients may also read. The last game session's
 * length and end are upstream's game state, which a desktop's session sets on
 * the server, measured to the device's time; a client's own write is dropped.
 */
const SHARED_SERVER_WRITTEN_KEYS = [
    'lastUserLoggedIn',
    'VRCX_databaseVersion',
    'VRCX_lastGameSessionMs',
    'VRCX_lastGameOfflineAt'
];

const ENDPOINT = { endpointDomain: 'https://api.vrchat.cloud/api/1' };

const SERVER_SRC = path.resolve(import.meta.dirname, '../src');

afterEach(() => {
    delete process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO;
});

describe('isMethodAllowed', () => {
    it.each([
        ['webapi', 'Execute', true],
        ['webapi', 'ExecuteJson', false],
        ['webapi', 'GetCookies', false],
        ['config', 'init', true],
        ['config', 'getObject', true],
        ['config', 'setArray', true],
        ['config', 'remove', true],
        ['config', 'transformKey', false],
        ['update', 'getUpdateInfo', true],
        ['usercache', 'get', true],
        ['entitycache', 'getFresh', true],
        ['apikeys', 'revoke', true],
        ['apikeys', 'hasOwnProperty', false],
        ['db', 'getGameLogDatabase', true],
        ['db', 'constructor', false],
        ['nope', 'get', false]
    ])('%s.%s: %s', (target, method, allowed) => {
        expect(isMethodAllowed(target, method)).toBe(allowed);
    });
});

describe('checkConfigWrite', () => {
    it.each([
        ['setString', 'VRCX_ServerTotpSecret', 'refuse'],
        ['remove', 'vrcx_serverapikeys', 'refuse'],
        ['setString', 'VRCXHeadless_ActivitySessionRules', 'refuse'],
        ['setInt', 'seen_avatars_backfill_cursor', 'refuse'],
        ['setString', 'VRCX_forkUpdateRepo', 'refuse'],
        ['setBool', 'enablePrimaryPassword', 'ignore'],
        ['setInt', 'VRCX_DATABASEVERSION', 'ignore'],
        ['remove', 'enablePrimaryPassword', 'ignore'],
        ['setString', 'lastUserLoggedIn', 'allow'],
        ['remove', 'lastUserLoggedIn', 'allow'],
        ['getString', 'VRCX_ServerTotpSecret', 'allow'],
        ['setString', 'savedCredentials', 'allow'],
        ['setObject', 'savedCredentials', 'refuse'],
        ['setArray', 'SAVEDCREDENTIALS', 'refuse'],
        ['remove', 'savedCredentials', 'refuse']
    ])('%s(%s): %s', (method, key, decision) => {
        expect(checkConfigWrite(method, key)).toBe(decision);
    });

    it('allows the update repository when the operator lets clients choose', () => {
        process.env.VRCX_ALLOW_CLIENT_UPDATE_REPO = '1';
        expect(checkConfigWrite('setString', 'VRCX_forkUpdateRepo')).toBe('allow');
    });
});

describe('readConfigForClient', () => {
    const repository = {
        async getString(key: string) {
            return `stored:${key}`;
        },
        async getBool() {
            return true;
        }
    };

    it.each([
        ['getString', 'VRCX_ServerSessionSecret', 'dflt', 'dflt'],
        ['getString', ['VRCX_ServerApiKeys'], null, null],
        ['getBool', 'enablePrimaryPassword', true, false],
        ['getString', 'lastUserLoggedIn', '', 'stored:lastUserLoggedIn'],
        // Not a JSON object, so nothing survives redaction.
        ['getString', 'savedCredentials', '', '{}']
    ])('%s(%j) gives %j', async (method, key, fallback, expected) => {
        expect(await readConfigForClient(repository, method, key, fallback)).toEqual(expected);
    });
});

describe('saved logins and the primary password', () => {
    // A fixture value, not a real password.
    const saved = JSON.stringify({
        usr_a: { user: { id: 'usr_a' }, loginParams: { username: 'alpha', password: 'fixture-pw', endpoint: '' } }
    });

    function repositoryWith(primaryPassword: boolean) {
        return {
            async getString(key: string, fallback: unknown) {
                return key === 'savedCredentials' ? saved : fallback;
            },
            async getBool(_key: string, fallback: unknown) {
                return primaryPassword ? true : fallback;
            }
        };
    }

    it('completes a placeholder login only while the primary password is off', async () => {
        expect(
            await buildExecutePolicy(repositoryWith(false), ENDPOINT).substitutePassword(
                'alpha',
                'https://api.vrchat.cloud'
            )
        ).toEqual({ password: 'fixture-pw', userId: 'usr_a' });
        expect(
            await buildExecutePolicy(repositoryWith(true), ENDPOINT).substitutePassword(
                'alpha',
                'https://api.vrchat.cloud'
            )
        ).toBeNull();
    });

    it('still offers the placeholder while the primary password is on, so a click is not taken for an expired session', async () => {
        const copy = JSON.parse(
            asText(await readConfigForClient(repositoryWith(true), 'getString', 'savedCredentials', '{}'))
        );
        expect(copy.usr_a.loginParams.password).toBe(PASSWORD_PLACEHOLDER);
        expect(JSON.stringify(copy)).not.toContain('fixture-pw');
    });

    it('warns at start-up only when the primary password is stored on', async () => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await warnPrimaryPasswordStored(repositoryWith(false));
            expect(warn).not.toHaveBeenCalled();
            await warnPrimaryPasswordStored(repositoryWith(true));
            expect(warn).toHaveBeenCalledTimes(1);
            expect(JSON.stringify(warn.mock.calls)).not.toContain('fixture-pw');
        } finally {
            warn.mockRestore();
        }
    });
});

/**
 * Writes of whatever key they find, which add no key of their own: the start-up removal of values stored as
 * "[object Object]" (`config-repair.ts`), which no key can mean. By file and call.
 */
const ANY_KEY_REMOVALS = new Set(['config-repair.ts handle.configRepository.remove(key)']);

/** `configRepository.set*(key, …)` and `.remove(key)` in the server's own code. */
function serverWrittenKeys(): { keys: Set<string>; unresolved: string[] } {
    const keys = new Set<string>();
    const unresolved: string[] = [];
    const files = readdirSync(SERVER_SRC, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'));
    for (const name of files) {
        const filePath = path.join(SERVER_SRC, name);
        const source = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
        const constants = new Map<string, string>();
        const collect = (node: ts.Node) => {
            if (
                ts.isVariableDeclaration(node) &&
                ts.isIdentifier(node.name) &&
                node.initializer &&
                ts.isStringLiteralLike(node.initializer)
            ) {
                constants.set(node.name.text, node.initializer.text);
            }
            ts.forEachChild(node, collect);
        };
        collect(source);
        const visit = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                /^(set(String|Bool|Int|Float|Object|Array)|remove)$/.test(node.expression.name.text) &&
                node.expression.expression.getText(source).endsWith('configRepository')
            ) {
                const [first] = node.arguments;
                if (ANY_KEY_REMOVALS.has(`${path.basename(name)} ${node.getText(source)}`)) {
                    // Not a key of its own; see ANY_KEY_REMOVALS.
                } else if (first && ts.isStringLiteralLike(first)) {
                    keys.add(first.text);
                } else if (first && ts.isIdentifier(first) && constants.has(first.text)) {
                    keys.add(constants.get(first.text));
                } else {
                    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
                    unresolved.push(`${name}:${line} ${node.getText(source)}`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return { keys, unresolved };
}

describe('config keys the server writes', () => {
    it('are each server-only or deliberately shared', () => {
        const { keys, unresolved } = serverWrittenKeys();
        expect(unresolved).toEqual([]);
        // Fail closed if the scan stops seeing the server's writes.
        expect(keys.size).toBeGreaterThanOrEqual(5);
        const known = new Set([...SERVER_ONLY_CONFIG_KEYS, ...SHARED_SERVER_WRITTEN_KEYS]);
        expect([...keys].filter((key) => !known.has(key))).toEqual([]);
    });
});

describe('the pipeline token route', () => {
    const endpoint = ENDPOINT.endpointDomain;

    it.each([
        'https://api.vrchat.cloud/api/1/auth',
        'https://api.vrchat.cloud/api/1/auth/',
        'https://api.vrchat.cloud/api/1/auth?x=1',
        'https://api.vrchat.cloud/api/1/%61uth',
        'https://api.vrchat.cloud/api/1\\auth',
        'https://api.vrchat.cloud/API/1/AUTH',
        'https://api.vrchat.cloud/api/1//auth',
        'https://api.vrchat.cloud//api/1/auth',
        'https://api.vrchat.cloud/api/1/users/../auth',
        'https://api.vrchat.cloud/api/1/users/%2e%2e/auth',
        'https://api.vrchat.cloud/api/1/auth;x',
        'https://api.vrchat.cloud/api/1/auth%3bx',
        'https://api.vrchat.cloud/api;v/1/auth',
        'https://other.example.test/api/1/auth'
    ])('matches %s', (url) => {
        expect(isAuthRoute(url, endpoint)).toBe(true);
    });

    it.each([
        'https://api.vrchat.cloud/api/1/auth/user',
        'https://api.vrchat.cloud/api/1/auth;x/user',
        'https://api.vrchat.cloud/api/1/authx',
        'https://api.vrchat.cloud/api/2/auth',
        'not a url'
    ])('does not match %s', (url) => {
        expect(isAuthRoute(url, endpoint)).toBe(false);
    });

    it("matches /auth under the server's own endpoint, with or without its trailing slash", () => {
        for (const own of ['https://vrc.example.test/custom', 'https://vrc.example.test/custom/']) {
            expect(isAuthRoute('https://vrc.example.test/custom/auth', own)).toBe(true);
            expect(isAuthRoute('https://vrc.example.test/CUSTOM//auth/', own)).toBe(true);
            expect(isAuthRoute('https://elsewhere.example.test/custom/auth', own)).toBe(false);
        }
    });

    it('answers locally only a GET', () => {
        const url = 'https://api.vrchat.cloud/api/1/auth/';
        expect(isLocalAuthRequest({ url }, endpoint)).toBe(true);
        expect(isLocalAuthRequest({ url, method: 'get' }, endpoint)).toBe(true);
        expect(isLocalAuthRequest({ url, method: 'POST' }, endpoint)).toBe(false);
    });

    it("refuses the route and non-http schemes in a client's policy, on any hop", () => {
        const policy = buildExecutePolicy({}, ENDPOINT);
        expect(policy.checkUrl('https://api.vrchat.cloud/api/1/%61uth/')).toBe(AUTH_ROUTE_REFUSAL);
        expect(policy.checkUrl('https://api.vrchat.cloud/api/1/auth/user')).toBeNull();
        expect(policy.checkUrl('http://192.168.1.20:8080/api/v1/avatars/search?name=x')).toBeNull();
        expect(policy.checkUrl('file:///etc/passwd')).toBe(SCHEME_REFUSAL);
        expect(policy.checkUrl('not a url')).toBe(SCHEME_REFUSAL);
    });
});

describe('config keys only the server writes', () => {
    const USER = 'usr_11111111-2222-3333-4444-555555555555';
    const KEYS = [
        `friendLogInit_${USER}`,
        `FRIENDLOGINIT_${USER}`,
        `VRCX_lastStoreTime_${USER}`,
        `vrcx_laststoretime_${USER}`,
        `VRCX_currentUserGroups_${USER}`,
        `Vrcx_CurrentUserGroups_${USER}`,
        `VRCX_friendNumber_${USER}`,
        `vrcx_FRIENDNUMBER_${USER}`,
        // The game state a desktop's session sets, which the server writes from its device channel.
        'isGameNoVR',
        'VRCX_lastGameSessionMs',
        'vrcx_LASTGAMEOFFLINEAT'
    ];

    function repository(initial: Record<string, unknown>) {
        const stored = new Map(Object.entries(initial).map(([key, value]) => [key.toLowerCase(), value]));
        const repo: Record<string, any> = {
            async remove(key) {
                stored.delete(String(key).toLowerCase());
            }
        };
        for (const type of ['String', 'Bool', 'Int', 'Float', 'Object', 'Array']) {
            repo[`get${type}`] = async (key, fallback = null) => stored.get(String(key).toLowerCase()) ?? fallback;
            repo[`set${type}`] = async (key, value) => void stored.set(String(key).toLowerCase(), value);
        }
        return { stored, handle: { database: {}, configRepository: repo } as any };
    }

    it.each(KEYS)('a client write or remove of %s stores nothing and publishes nothing', async (key) => {
        const { dispatchRpc } = await import('../src/rpc.ts');
        const { stored, handle } = repository({ [key]: 'server' });
        const setString = vi.fn();
        handle.configRepository.setString = setString;
        handle.configRepository.remove = setString;
        const debug = vi.spyOn(log, 'debug').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn');
        for (const [method, args] of [
            ['setString', [key, 'client']],
            ['setInt', [key, 1]],
            ['setObject', [key, { client: true }]],
            ['remove', [key]]
        ] as const) {
            expect(checkConfigWrite(method, key)).toBe('ignore');
            expect(await dispatchRpc(handle, { target: 'config', method, args: [...args] })).toEqual({
                ok: true,
                result: { version: 0 }
            });
        }
        // Nothing reached the repository, so there was no write to publish.
        expect(setString).not.toHaveBeenCalled();
        expect(stored.get(key.toLowerCase())).toBe('server');
        expect(debug).toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        debug.mockRestore();
        warn.mockRestore();
    });

    it.each(KEYS)('a client reads %s as stored', async (key) => {
        const { handle } = repository({ [key]: 'server' });
        expect(await readConfigForClient(handle.configRepository, 'getString', key, null)).toBe('server');
    });

    it('leaves a key that only shares the start of a name alone', () => {
        expect(checkConfigWrite('setString', 'friendLogInitialised')).toBe('allow');
        expect(checkConfigWrite('setString', `VRCX_friendNumberOfThings`)).toBe('allow');
    });
});

describe('config versions over RPC', () => {
    const KEY = 'VRCX_autoAcceptInviteGroups';
    let dir: string;
    let handle: any;
    let dispatch: typeof import('../src/rpc.ts').dispatchRpc;
    const call = (method: string, args: unknown[], base?: number) =>
        dispatch(handle, { target: 'config', method, args, ...(base === undefined ? {} : { base }) });

    beforeEach(async () => {
        ({ dispatchRpc: dispatch } = await import('../src/rpc.ts'));
        const { openDatabase } = await import('../src/db/database.ts');
        dir = mkdtempSync(path.join(tmpdir(), 'vrcx-config-base-'));
        handle = await openDatabase({ databasePath: path.join(dir, 'VRCX.sqlite3'), create: true });
        await handle.configRepository.init();
    });

    afterEach(async () => {
        await handle.close();
        rmSync(dir, { recursive: true, force: true });
    });

    it('answers a read with the value as its getter reads it, and the version', async () => {
        await handle.configRepository.setBool('VRCX_versioned', true);
        expect(await call('getBool', ['VRCX_versioned', false])).toEqual({
            ok: true,
            result: { value: true, version: 1 }
        });
        expect(await call('getString', ['VRCX_unset', 'd'])).toEqual({ ok: true, result: { value: 'd', version: 0 } });
    });

    it('never pairs a value with a version newer than it: a write between the two reads makes the base stale', async () => {
        await handle.configRepository.setString(KEY, '["before"]');
        const getVersion = handle.configVersions.getVersion;
        const getString = handle.configRepository.getString;
        let raced = false;
        const raceOnce = async () => {
            if (!raced) {
                raced = true;
                await handle.configRepository.setString(KEY, '["other device"]');
            }
        };
        // Another device's write lands between the reply's two reads, whichever the read makes first.
        handle.configVersions.getVersion = async (key: string) => {
            const version = await getVersion(key);
            await raceOnce();
            return version;
        };
        handle.configRepository.getString = async (key: string, fallback: unknown) => {
            const value = await getString.call(handle.configRepository, key, fallback);
            await raceOnce();
            return value;
        };
        let read;
        try {
            read = await call('getString', [KEY, '[]']);
        } finally {
            handle.configVersions.getVersion = getVersion;
            handle.configRepository.getString = getString;
        }
        // A write based on a value older than the stored one is refused (one based on the newest may be too).
        expect(read.result.value).toBe('["other device"]');
        const write = await call('setString', [KEY, '["mine"]'], read.result.version);
        expect(write).toMatchObject({ ok: false, code: 'staleBase' });
    });

    it('refuses a whole-value write with no base, or an older one, with the current value and version', async () => {
        const first = await call('getString', [KEY, '[]']);
        expect(await call('setString', [KEY, '["a"]'], first.result.version)).toEqual({
            ok: true,
            result: { version: first.result.version + 1 }
        });
        const current = { value: '["a"]', version: first.result.version + 1 };
        expect(await call('setString', [KEY, '["b"]'], first.result.version)).toMatchObject({
            ok: false,
            code: 'staleBase',
            current
        });
        expect(await call('setString', [KEY, '["c"]'])).toMatchObject({ ok: false, code: 'staleBase', current });
        expect(await call('remove', [KEY])).toMatchObject({ ok: false, code: 'staleBase', current });
        expect(await handle.configRepository.getString(KEY)).toBe('["a"]');
    });

    it('accepts a whole-value write of the stored value with any base, and raises nothing', async () => {
        await handle.configRepository.setString(KEY, '["a"]');
        const { result } = await call('getString', [KEY, '[]']);
        for (const base of [undefined, 0, result.version]) {
            expect(await call('setString', [KEY, result.value], base)).toEqual({
                ok: true,
                result: { version: result.version }
            });
        }
        expect((await call('getString', [KEY, '[]'])).result).toEqual(result);
    });

    it('takes a single-value write with no base', async () => {
        expect((await call('setString', ['VRCX_autoAcceptInviteRequests', 'All'])).ok).toBe(true);
    });

    // As they arrive on the wire: parsed JSON, where `__proto__` is an own property.
    it.each([
        ['setObject', JSON.parse('{"a":{"ok":1,"nested":[{"__proto__":{"polluted":true}}]}}')],
        ['setString', '{"a":{"constructor":{"prototype":1}}}'],
        ['setArray', JSON.parse('[{"prototype":true}]')],
        ['setString', '{"__proto__":{"polluted":true}}']
    ])('refuses %s of a value naming a prototype key at any depth', async (method, value) => {
        const reply = await call(method, ['VRCX_proto', value]);
        expect(reply.ok).toBe(false);
        expect(reply.error).toMatch(/may not hold the property (__proto__|constructor|prototype)/);
        expect(await handle.configRepository.getString('VRCX_proto')).toBeNull();
    });

    // Judged from the stored string: numbers are written with setString too.
    it.each([
        ['setString', 'VRCX_navPanelWidth', 'wide'],
        ['setBool', 'VRCX_navPanelWidth', true],
        ['setString', 'VRCX_hideNicknames', 'yes'],
        ['setInt', 'VRCX_profileBackgroundOpacity', Number.NaN],
        ['setString', 'VRCX_sidebarSortMethods', '[not json'],
        // Valid JSON of the wrong shape: upstream indexes or iterates these without checking.
        ['setString', 'VRCX_sidebarSortMethods', '{}'],
        ['setString', 'sharedFeedFilters', '[]'],
        ['setString', 'sharedFeedFilters', '{"noty":{}}'],
        ['setString', 'VRCX_chatboxUserBlacklist', 'null']
    ])('refuses %s of %s with a value of the wrong type, storing nothing', async (method, key, value) => {
        const reply = await call(method, [key, value]);
        expect(reply.ok).toBe(false);
        expect(reply.error).toMatch(/must be an? (integer|boolean|number|json|JSON array|JSON object)/);
        expect(await handle.configRepository.getString(key)).toBeNull();
    });

    // A client that misread a reply (a web bundle older than the server took each read's `{value, version}` as the
    // value) wrote it back with setString, and the key then held "[object Object]" for every client: the language
    // showed as that in Settings. An array would become "a,b" just as silently. Passing proves neither reaches a
    // setter that stores its value as text, for any key, setting or not, and the stored value is left as it was.
    it.each([
        ['setString', 'VRCX_appLanguage', { value: 'ja', version: 2 }],
        ['setString', 'VRCX_notASetting', { a: 1 }],
        ['setInt', 'VRCX_navPanelWidth', { value: 240, version: 1 }],
        ['setFloat', 'VRCX_profileBackgroundOpacity', { value: 0.5 }],
        ['setString', 'VRCX_notASetting', ['a', 'b']],
        ['setInt', 'VRCX_notASetting', ['240']],
        ['setFloat', 'VRCX_profileBackgroundOpacity', [0.5]]
    ])('refuses %s of %s with an object or array, which it would store as text', async (method, key, value) => {
        const reply = await call(method, [key, value]);
        expect(reply.ok).toBe(false);
        expect(reply.error).toMatch(/must not be an object or array/);
        expect(await handle.configRepository.getString(key)).toBeNull();
    });

    it.each([
        ['setString', 'VRCX_clearVRCXCacheFrequency', '7200'],
        ['setInt', 'VRCX_notificationOpacity', 0.5],
        ['setBool', 'VRCX_hideNicknames', false],
        ['setString', 'VRCX_desktopToast', 'Always'],
        ['setString', 'VRCX_overlayHand', '1'],
        ['setString', 'VRCX_notASetting', 'anything'],
        ['setString', 'VRCX_sidebarSortMethods', '["Sort by Status"]'],
        ['setString', 'sharedFeedFilters', '{"noty":{},"wrist":{},"alarm":{}}'],
        ['setString', 'VRCX_chatboxUserBlacklist', ''],
        ['setString', 'VRCX_trayDotRules', '[]']
    ])('accepts %s of %s with a value its getter reads', async (method, key, value) => {
        // Based on the version it read, as a whole-value key's write must be.
        const { version } = (await call('getString', [key, null])).result;
        expect((await call(method, [key, value], version)).ok).toBe(true);
    });
});
