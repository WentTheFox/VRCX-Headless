/**
 * The server answers its own calls of `database.getGamelogDatabase` with no
 * rows (`server/src/device/server-player-list.ts`), so that upstream's
 * player-list loader cannot rebuild a restored session's instance from the
 * wrong rows. That is safe only while the loader, `tryLoadPlayerList`, is the
 * method's one caller: a second one that a sync brings would silently read
 * nothing on the server. This finds every call in upstream's source and pins
 * the one. When it fails, decide whether the new caller may see no rows on
 * the server, and widen or narrow the guard before updating the list here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { findCalls, parseSource, UPSTREAM_SRC } from './scan.ts';

/** Upstream's source files under `src/`, tests left out. */
function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === 'node_modules' || entry.name === '__tests__' ? [] : sourceFiles(full);
        }
        return /\.(js|mjs|ts|vue)$/.test(entry.name) && !/\.test\.(js|ts)$/.test(entry.name) ? [full] : [];
    });
}

/** The name of the function a node sits in: a declaration's, a method's, or the variable a function is assigned to. */
function enclosingFunction(node: ts.Node): string | null {
    for (let current = node.parent; current; current = current.parent) {
        if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) {
            return current.name.getText();
        }
        if (
            (ts.isFunctionExpression(current) || ts.isArrowFunction(current)) &&
            ts.isVariableDeclaration(current.parent)
        ) {
            return current.parent.name.getText();
        }
    }
    return null;
}

describe('the callers of getGamelogDatabase', () => {
    it('are upstream’s player-list loader only', () => {
        const callers: string[] = [];
        for (const file of sourceFiles(UPSTREAM_SRC)) {
            const text = readFileSync(file, 'utf8');
            if (!text.includes('getGamelogDatabase')) {
                continue;
            }
            const relative = path.relative(UPSTREAM_SRC, file).replaceAll('\\', '/');
            if (file.endsWith('.vue')) {
                // A component's script is not parsed here: any mention is a caller to look at.
                callers.push(`${relative}: mentioned`);
                continue;
            }
            for (const call of findCalls(parseSource(file), 'getGamelogDatabase')) {
                callers.push(`${relative}: ${enclosingFunction(call) ?? '(top level)'}`);
            }
        }
        expect(callers).toEqual(['coordinators/gameLogCoordinator.js: tryLoadPlayerList']);
    });
});
