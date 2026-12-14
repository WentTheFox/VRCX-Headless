/**
 * `scripts/check-web-app-api.mts`: the web bundle's `AppApi` calls against
 * what the web client's `AppApi` answers or refuses on purpose.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    appApiMembers,
    bundleCalls,
    checkAppApiCalls,
    REFUSED_IN_WEB,
    shimMethods
} from '../../scripts/check-web-app-api.mts';

const dirs: string[] = [];

/** A fake bundle: file name to minified code. */
function bundle(files: Record<string, string>): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'web-bundle-'));
    dirs.push(dir);
    for (const [name, code] of Object.entries(files)) {
        writeFileSync(path.join(dir, name), code);
    }
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const PROVIDED = new Set(['OpenLink', 'GetZoom']);

describe('appApiMembers', () => {
    it('reads direct, window., string-key and aliased calls, and skips computed keys', () => {
        const code =
            'AppApi.OpenLink(e);window.AppApi.GetZoom();globalThis.AppApi["SetZoom"](1);' +
            'function f(){const t=AppApi;t.ShowDevTools()}function g(t){t.NotAppApi()}AppApi[n]();';
        expect(appApiMembers(code)).toEqual(['OpenLink', 'GetZoom', 'SetZoom', 'ShowDevTools']);
    });

    it('stops following an alias where a parameter or local of the same name hides it', () => {
        const code =
            'function f(){const t=AppApi;t.OpenLink();rows.map(t=>t.name);' +
            'function g(){let t=1;t.toFixed()}return function(){t.GetZoom()}}';
        expect(appApiMembers(code)).toEqual(['OpenLink', 'GetZoom']);
    });

    it('hides an alias only inside the block that redeclares it', () => {
        expect(appApiMembers('const t=AppApi;function f(){try{}catch(t){t.InCatch()}t.AfterCatch()}')).toEqual([
            'AfterCatch'
        ]);
        expect(
            appApiMembers('const t=AppApi;function f(){if(x){let t=1;t.InLet()}{const t=2;t.InConst()}t.AfterBlocks()}')
        ).toEqual(['AfterBlocks']);
        expect(appApiMembers('const t=AppApi;for(let t=0;t<2;t++){t.InLoop()}t.AfterLoop()')).toEqual(['AfterLoop']);
        expect(appApiMembers('const t=AppApi;for(const t of rows){t.InForOf()}t.AfterForOf()')).toEqual(['AfterForOf']);
    });

    it('hides an alias in the whole function for var and function declarations', () => {
        expect(appApiMembers('const t=AppApi;function f(){if(x){var t=1}t.HiddenByVar()}t.Outside()')).toEqual([
            'Outside'
        ]);
        expect(appApiMembers('const t=AppApi;function f(){t.HiddenByFunction();{function t(){}}}')).toEqual([]);
    });

    it('parses a script that is not a module', () => {
        expect(appApiMembers('with(o){AppApi.OpenLink()}')).toEqual(['OpenLink']);
    });
});

describe('checkAppApiCalls', () => {
    it('passes a bundle that calls only provided or refused methods', () => {
        const calls = bundleCalls(bundle({ 'a.js': 'AppApi.OpenLink(e)', 'b.js': 'AppApi.ShowDevTools()' }));
        expect(checkAppApiCalls(calls, PROVIDED, ['ShowDevTools'])).toEqual([]);
    });

    it('fails a call the shim neither answers nor refuses, naming its file', () => {
        const calls = bundleCalls(bundle({ 'index-abc.js': 'AppApi.OpenLink(e);AppApi.NewNativeThing()' }));
        expect(checkAppApiCalls(calls, PROVIDED, [])).toEqual([
            expect.stringMatching(/^AppApi\.NewNativeThing \(index-abc\.js\) is neither answered/)
        ]);
    });

    it('fails a bundle with no AppApi calls', () => {
        const calls = bundleCalls(bundle({ 'a.js': 'console.log(1)' }));
        expect(checkAppApiCalls(calls, PROVIDED, [])).toEqual([expect.stringMatching(/^found no AppApi calls/)]);
    });

    it('fails a refused entry that the shim answers or the bundle no longer calls', () => {
        const calls = bundleCalls(bundle({ 'a.js': 'AppApi.OpenLink(e)' }));
        expect(checkAppApiCalls(calls, PROVIDED, ['OpenLink', 'Gone'])).toEqual([
            'AppApi.OpenLink is listed as refused but the shim answers it',
            'AppApi.Gone is listed as refused but the bundle no longer calls it'
        ]);
    });
});

describe('the real shim and list', () => {
    it("reads the shim's methods", () => {
        const methods = shimMethods();
        expect(methods.has('OpenLink')).toBe(true);
        expect(methods.size).toBeGreaterThanOrEqual(10);
    });

    it('lists no method twice, and none the shim answers', () => {
        expect(new Set(REFUSED_IN_WEB).size).toBe(REFUSED_IN_WEB.length);
        const methods = shimMethods();
        expect(REFUSED_IN_WEB.filter((method) => methods.has(method))).toEqual([]);
    });
});
