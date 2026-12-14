/**
 * The server's half of the native-answers contract: every `AppApi`,
 * `LogWatcher`, `Discord` and `AssetBundleManager` method called in a module
 * the server can load has a fixed answer in `server/src/native-answers.ts`.
 * A method upstream starts calling fails here, naming the file, rather than
 * answering `undefined` unnoticed. The web client's half is
 * `scripts/check-web-app-api.mts`.
 */
import path from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { NATIVE_ANSWERS, type NativeClass } from '../src/native-answers.ts';
import { serverModuleClosure } from './contract/module-closure.ts';
import { expectFound, findMemberCalls, lineOf, parseSource, UPSTREAM_SRC } from './contract/scan.ts';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const CLASSES = Object.keys(NATIVE_ANSWERS) as NativeClass[];

/** Class → method → where it is called (`file:line`). */
let calls: Map<NativeClass, Map<string, string[]>>;
let closure: string[];

beforeAll(async () => {
    closure = await serverModuleClosure([path.join(repoRoot, 'server', 'src', 'cli.ts')]);
    expectFound(
        closure.filter((file) => file.startsWith(UPSTREAM_SRC)),
        'upstream modules in the server closure'
    );
    calls = new Map(CLASSES.map((name) => [name, new Map()]));
    for (const file of closure) {
        const source = parseSource(file);
        for (const className of CLASSES) {
            for (const { method, call } of findMemberCalls(source, className)) {
                const where = `${path.relative(repoRoot, file)}:${lineOf(call)}`;
                const sites = calls.get(className);
                sites.set(method, [...(sites.get(method) ?? []), where]);
            }
        }
    }
}, 60_000);

describe('native answer table', () => {
    it.each(CLASSES)('lists every %s method the server can call', (className) => {
        const found = expectFound([...calls.get(className).keys()], `${className} calls in the server closure`);
        const missing = found
            .filter((method) => !Object.hasOwn(NATIVE_ANSWERS[className], method))
            .map((method) => `${className}.${method} (${calls.get(className).get(method).join(', ')})`);
        expect(missing).toEqual([]);
    });

    it("follows the server's aliases, as its resolve hook does", () => {
        expect(closure).toContain(path.join(repoRoot, 'server', 'src', 'shims', 'i18n.ts'));
        expect(closure).not.toContain(path.join(UPSTREAM_SRC, 'plugins', 'i18n.js'));
    });

    it('finds the calls the crash check and the game-log read depend on', () => {
        expect(calls.get('AppApi').has('VrcClosedGracefully')).toBe(true);
        expect(calls.get('LogWatcher').has('Get')).toBe(true);
    });

    it('answers that the game closed gracefully and is not running', () => {
        expect(NATIVE_ANSWERS.AppApi.VrcClosedGracefully()).toBe(true);
        expect(NATIVE_ANSWERS.AppApi.IsGameRunning()).toBe(false);
        expect(NATIVE_ANSWERS.AppApi.IsSteamVRRunning()).toBe(false);
        expect(NATIVE_ANSWERS.AppApi.HasVRChatRegistryFolder()).toBe(false);
        expect(NATIVE_ANSWERS.LogWatcher.Get()).toEqual([]);
    });
});
