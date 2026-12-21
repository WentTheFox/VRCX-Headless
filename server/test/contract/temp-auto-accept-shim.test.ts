/**
 * The clients' replacements for the fork's temporary auto-accept module
 * offer every export the module has, so nothing that imports it breaks
 * when a client build aliases it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import * as desktopDispatch from '../../../client-desktop/shims/temp-auto-accept-dispatch.ts';
import * as webShim from '../../../client-web/shims/temp-auto-accept.ts';
import { expectFound } from './scan.ts';

const MODULE = path.resolve(import.meta.dirname, '../../../vrcx-patched/src/shared/utils/tempAutoAccept.js');

function moduleExports(): string[] {
    const source = readFileSync(MODULE, 'utf8');
    return expectFound(
        [...source.matchAll(/^export\s+(?:async\s+)?(?:const|let|function)\s+(\w+)/gm)].map((match) => match[1]),
        'exports of the temporary auto-accept module'
    );
}

describe('the temporary auto-accept shims', () => {
    it.each([
        ['web client', webShim],
        ['desktop dispatcher', desktopDispatch]
    ])('the %s has every export of the module', (_name, shim) => {
        const missing = moduleExports().filter((name) => !(name in shim));
        expect(missing).toEqual([]);
    });
});
