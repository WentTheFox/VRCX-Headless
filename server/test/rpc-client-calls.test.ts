/**
 * Every RPC call the fork's client code sends must be one the server's
 * allow-lists accept (`server/src/rpc-access.ts`), so a shim gaining a call
 * fails here, not in a user's console. Calls are found in the source: the
 * literal `rpcCall('<target>', '<method>'` and `agent.rpc('<target>', '<method>'`
 * forms, the main process's `{ target, method }` bodies, the API key bridge's
 * method list, and the config shims' own method names.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { ClientConfigRepository as DesktopConfigRepository } from '../../client-desktop/shims/config.ts';
import { ClientConfigRepository as WebConfigRepository } from '../../client-web/shims/config.ts';
import { DB_CLIENT_METHODS } from '../../shared/protocol/access.ts';
import { DB_MANIFEST } from '../../shared/protocol/db-manifest.ts';
import { isMethodAllowed } from '../src/rpc-access.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

function filesUnder(dir: string, pattern: RegExp): string[] {
    return readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' })
        .filter((name) => pattern.test(name) && !name.includes('node_modules'))
        .map((name) => path.join(ROOT, dir, name));
}

const SOURCES = [
    ...filesUnder('client-web/shims', /\.ts$/),
    ...filesUnder('client-desktop/shims', /\.ts$/),
    ...filesUnder('overlay/src', /\.(js|vue)$/),
    ...filesUnder('overlay/src-electron', /\.js$/),
    path.join(ROOT, 'server/src/api-keys-page.ts')
];

const CALL_PATTERNS = [
    /\brpcCall\(\s*'([a-z]+)'\s*,\s*'(\w+)'/g,
    /\.rpc\(\s*'([a-z]+)'\s*,\s*'(\w+)'/g,
    /\btarget:\s*'([a-z]+)'\s*,\s*method:\s*'(\w+)'/g
];

function clientCalls(): Set<string> {
    const calls = new Set<string>();
    for (const file of SOURCES) {
        const text = readFileSync(file, 'utf8');
        for (const pattern of CALL_PATTERNS) {
            for (const [, target, method] of text.matchAll(pattern)) {
                calls.add(`${target}.${method}`);
            }
        }
        // The config repository's own calls on the `config` target.
        for (const [, method] of text.matchAll(/\bthis\.#rpc\(\s*'(\w+)'/g)) {
            calls.add(`config.${method}`);
        }
        // The API key page asks the desktop to forward these to `apikeys`.
        for (const [, method] of text.matchAll(/\bbridgeCall\(\s*'(\w+)'/g)) {
            calls.add(`apikeys.${method}`);
        }
        const bridge = text.match(/BRIDGE_METHODS = new Set\(\[([^\]]*)\]\)/);
        for (const [, method] of bridge?.[1].matchAll(/'(\w+)'/g) ?? []) {
            calls.add(`apikeys.${method}`);
        }
    }
    for (const Repository of [WebConfigRepository, DesktopConfigRepository]) {
        for (const method of Object.getOwnPropertyNames(Repository.prototype)) {
            // The shim's own: they manage its cache, and a snapshot refresh calls `config.snapshot`.
            if (!['constructor', 'applyRemote', 'refreshSnapshot', 'versionOf'].includes(method)) {
                calls.add(`config.${method}`);
            }
        }
    }
    return calls;
}

describe('client RPC calls', () => {
    it('are all allowed by the server', () => {
        const calls = clientCalls();
        const targets = new Set([...calls].map((call) => call.split('.')[0]));
        // Fail closed if the patterns stop matching the clients.
        expect(targets.size).toBeGreaterThanOrEqual(6);
        const refused = [...calls].filter((call) => {
            const [target, method] = call.split('.');
            return !isMethodAllowed(target, method) || (target === 'db' && !DB_CLIENT_METHODS.includes(method));
        });
        expect(refused).toEqual([]);
        expect(calls).toContain('config.snapshot');
    });

    it('name in the database manifest every method upstream calls through the database shim', () => {
        // The client shims forward any `database.X(...)` to the `db` target, so these are its calls too.
        const methods = new Set<string>();
        for (const file of filesUnder('vrcx-patched/src', /\.(js|ts|vue)$/).filter(
            (name) => !/\.(test|spec)\./.test(name)
        )) {
            for (const [, method] of readFileSync(file, 'utf8').matchAll(/\bdatabase\.(\w+)\(/g)) {
                methods.add(method);
            }
        }
        expect(methods.size).toBeGreaterThan(100);
        expect([...methods].filter((method) => !Object.hasOwn(DB_MANIFEST, method))).toEqual([]);
    });
});
