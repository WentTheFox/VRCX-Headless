/**
 * The method lists in shared/protocol are the ones the server enforces: the
 * same arrays, not copies, and the request schema refuses what they leave out.
 */
import { describe, expect, it } from 'vitest';

import * as serverAccess from '../../src/rpc-access.ts';
import * as access from '../../../shared/protocol/access.ts';
import { RpcRequest } from '../../../shared/protocol/rpc.ts';

const TARGETS: [string, readonly string[], string][] = [
    ['webapi', access.WEBAPI_METHODS, 'WEBAPI_METHODS'],
    ['config', access.CONFIG_METHODS, 'CONFIG_METHODS'],
    ['update', access.UPDATE_METHODS, 'UPDATE_METHODS'],
    ['usercache', access.USERCACHE_METHODS, 'USERCACHE_METHODS'],
    ['entitycache', access.ENTITYCACHE_METHODS, 'ENTITYCACHE_METHODS'],
    ['apikeys', access.APIKEYS_METHODS, 'APIKEYS_METHODS'],
    ['request', access.REQUEST_METHODS, 'REQUEST_METHODS'],
    ['tempAutoAccept', access.TEMP_AUTO_ACCEPT_METHODS, 'TEMP_AUTO_ACCEPT_METHODS']
];

const SERVER_LISTS: Record<string, readonly string[]> = {
    WEBAPI_METHODS: serverAccess.WEBAPI_METHODS,
    CONFIG_METHODS: serverAccess.CONFIG_METHODS,
    UPDATE_METHODS: serverAccess.UPDATE_METHODS,
    USERCACHE_METHODS: serverAccess.USERCACHE_METHODS,
    ENTITYCACHE_METHODS: serverAccess.ENTITYCACHE_METHODS,
    APIKEYS_METHODS: serverAccess.APIKEYS_METHODS,
    REQUEST_METHODS: serverAccess.REQUEST_METHODS,
    TEMP_AUTO_ACCEPT_METHODS: serverAccess.TEMP_AUTO_ACCEPT_METHODS
};

describe('the server enforces the shared lists', () => {
    it.each(TARGETS)('%s: the same array, not a copy', (target, list, name) => {
        expect(serverAccess.CLIENT_TARGET_METHODS[target]).toBe(list);
        expect(SERVER_LISTS[name]).toBe(list);
    });

    it('re-exports the config getters and setters as they are', () => {
        expect(serverAccess.CONFIG_GETTERS).toBe(access.CONFIG_GETTERS);
        expect(serverAccess.CONFIG_SETTERS).toBe(access.CONFIG_SETTERS);
    });

    it('has a list for every target it serves to clients, and no other', () => {
        expect(Object.keys(serverAccess.CLIENT_TARGET_METHODS).toSorted()).toEqual(TARGETS.map(([t]) => t).toSorted());
    });

    it.each(TARGETS)('%s: allows exactly the listed methods', (target, list) => {
        for (const method of list) {
            expect(serverAccess.isMethodAllowed(target, method)).toBe(true);
        }
        expect(serverAccess.isMethodAllowed(target, 'notAMethod')).toBe(false);
        expect(serverAccess.isMethodAllowed(target, 'constructor')).toBe(false);
    });
});

describe('RpcRequest', () => {
    const TARGETS_WITH_REQUEST: [string, readonly string[]][] = [
        ...TARGETS.map(([target, list]): [string, readonly string[]] => [target, list]),
        ['request', access.REQUEST_METHODS]
    ];

    it.each(TARGETS_WITH_REQUEST)('%s: accepts every listed method', (target, list) => {
        for (const method of list) {
            expect(RpcRequest.safeParse({ target, method, args: [] }).success).toBe(true);
        }
    });

    it.each(TARGETS_WITH_REQUEST)('%s: refuses a method not on its list', (target) => {
        expect(RpcRequest.safeParse({ target, method: 'notAMethod', args: [] }).success).toBe(false);
    });

    it('refuses a method listed for another target', () => {
        expect(RpcRequest.safeParse({ target: 'webapi', method: 'getString', args: [] }).success).toBe(false);
    });

    it('takes any db method name, which the server then checks', () => {
        expect(RpcRequest.safeParse({ target: 'db', method: 'getUserMemo', args: ['usr_x'] }).success).toBe(true);
        expect(RpcRequest.safeParse({ target: 'db', method: '', args: [] }).success).toBe(false);
    });

    it('refuses an unknown target, too many arguments and a bad config base', () => {
        expect(RpcRequest.safeParse({ target: 'shell', method: 'run', args: [] }).success).toBe(false);
        expect(
            RpcRequest.safeParse({ target: 'webapi', method: 'Execute', args: Array.from({ length: 33 }) }).success
        ).toBe(false);
        expect(RpcRequest.safeParse({ target: 'config', method: 'setString', args: [], base: 3 }).success).toBe(true);
        expect(RpcRequest.safeParse({ target: 'config', method: 'setString', args: [], base: -1 }).success).toBe(false);
    });
});
