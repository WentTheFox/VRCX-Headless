/**
 * Device ingest keeps copies of three private upstream functions: the
 * location argument of the live path and of the start-up replay
 * (`server/src/ingest/location-rule.ts`), and the newest-row query behind an
 * unseen device's cursor (`server/src/device/cursor-query.ts`). Their parsed
 * source, comments and layout aside, is hashed here; when one changes
 * upstream, check the copy against it and then update the hash.
 */
import { createHash } from 'node:crypto';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { findFunction, parseUpstream } from './scan.ts';

const COPIED: { file: string; name: string; copy: string; hash: string }[] = [
    {
        file: 'coordinators/gameLogCoordinator.js',
        name: 'processGameLogEvent',
        copy: 'server/src/ingest/location-rule.ts',
        hash: '9c95466ef2790c38'
    },
    {
        file: 'coordinators/gameLogCoordinator.js',
        name: 'updateGameLog',
        copy: 'server/src/ingest/location-rule.ts',
        hash: 'e7966bfbab5dcc72'
    },
    {
        file: 'services/database/gameLog.js',
        name: 'getLastDateGameLogDatabase',
        copy: 'server/src/device/cursor-query.ts',
        hash: 'a2a0b567f0ea1829'
    }
];

/** The function as the printer writes it: no comments, one layout. */
function fingerprint(node: ts.Node): string {
    const printer = ts.createPrinter({ removeComments: true });
    const text = printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile());
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

describe('upstream functions ingest copies', () => {
    it.each(COPIED)('$name is unchanged since $copy was checked against it', ({ file, name, hash }) => {
        const fn = findFunction(parseUpstream(file), name);
        expect(fn, `${name} not found in ${file}`).toBeDefined();
        expect(fingerprint(fn)).toBe(hash);
    });
});
