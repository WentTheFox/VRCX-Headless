/**
 * A setting the fork's own code shows as changed before the server has
 * stored it must go back to the stored value when the write fails or is
 * refused, or the control keeps showing a value nobody stored. The fork's
 * Settings controls do that through `createOptimisticSetting`
 * (`overlay/src/shared/utils/optimisticSetting.js`).
 *
 * This test finds every settings write (`configRepository.set…` or
 * `.remove…`) in the fork's files inside upstream's tree and fails on one
 * not listed below with how a failed write is handled: a new optimistic
 * setting written without the helper, which would show a value the server
 * never stored.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { expectFound, lineOf } from './scan.ts';

const OVERLAY_SRC = path.resolve(import.meta.dirname, '../../../overlay/src');

/**
 * Each fork function that writes a setting, as `<file>#<function>`, and how a
 * failed write leaves what is shown.
 */
const WRITES: Record<string, string> = {
    'stores/settings/tempAutoAccept.js#write':
        'createOptimisticSetting: the stored hours are read back and shown after a failed write',
    'stores/settings/trayDot.js#write':
        'createOptimisticSetting: the stored rules are read back and shown after a failed write',
    'stores/vrcxUpdaterFork.js#setForkUpdateRepo':
        'puts the previous repository back and shows the refusal; Settings saves the field only on submit',
    'stores/currentInstance.js#publish':
        'not a person’s edit: the snapshot publisher logs a failed write and the next change writes it again'
};

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : sourceFiles(full);
        }
        return /\.(js|vue)$/.test(entry.name) && !entry.name.endsWith('.test.js') ? [full] : [];
    });
}

/** The script of a `.vue` file, or the whole of a `.js` file. */
function scriptOf(file: string): string {
    const text = readFileSync(file, 'utf8');
    if (!file.endsWith('.vue')) {
        return text;
    }
    return [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
}

/** The name of the function a node is in: its declaration's, its variable's or its property's. */
function enclosingName(node: ts.Node): string {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
        if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) {
            return at.name?.getText() ?? '<anonymous>';
        }
        if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
            const holder = at.parent;
            if ((ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) && holder.name) {
                return holder.name.getText();
            }
            if (ts.isCallExpression(holder)) {
                continue;
            }
            return '<anonymous>';
        }
    }
    return '<module>';
}

function settingsWrites(): { site: string; line: string }[] {
    const found: { site: string; line: string }[] = [];
    for (const file of sourceFiles(OVERLAY_SRC)) {
        const source = ts.createSourceFile(file, scriptOf(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const rel = path.relative(OVERLAY_SRC, file).split(path.sep).join('/');
        const visit = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                ts.isIdentifier(node.expression.expression) &&
                node.expression.expression.text === 'configRepository' &&
                /^(set|remove)/.test(node.expression.name.text)
            ) {
                found.push({ site: `${rel}#${enclosingName(node)}`, line: `${rel}:${lineOf(node)}` });
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

describe("the fork's settings writes", () => {
    // Passing proves every settings write in the fork's files has a recorded answer for a failed write, and that
    // the list names no write that is gone.
    it('each say how a failed write leaves what is shown', () => {
        const writes = expectFound(settingsWrites(), 'settings writes in overlay/src');
        const unlisted = writes.filter((write) => !(write.site in WRITES)).map((write) => write.line);
        expect(unlisted, 'add each to WRITES with how a failed write is handled').toEqual([]);
        const sites = new Set(writes.map((write) => write.site));
        expect(Object.keys(WRITES).filter((site) => !sites.has(site))).toEqual([]);
    });
});
