/**
 * While a client rebuilds its state after a gap in the sync stream, it must
 * raise no alerts for the events it catches up on. The `resync-alert-mute`
 * patch makes `playNoty` and `playNotyAlarm` return early while the resync
 * flag is set; that only works while every alarm, window flash, speech call
 * and toast or overlay dispatch in the notification store goes through one of
 * them. This test fails when upstream adds an alert path around them, renames
 * or removes them, or a sync drops the early return.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    expectFound,
    findCalls,
    findFunction,
    findStoreSetup,
    type FunctionLike,
    importOf,
    lineOf,
    parseSource,
    parseUpstream,
    UPSTREAM_SRC
} from './scan.ts';

const STORE_DIR = path.join(UPSTREAM_SRC, 'stores/notification');
const GATED = ['playNoty', 'playNotyAlarm'];
// The functions that reach the user directly. The overlay dispatch's members
// are added from the store's own `createOverlayDispatch()` destructuring.
const DIRECT_SINKS = ['playNotificationAlarm', 'flashWindow', 'speak', 'playNotyTTS'];
// Fetches a picture for a toast; raises nothing itself.
const NOT_SINKS = new Set(['notySaveImage']);

function storeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : storeFiles(path.join(dir, entry.name));
        }
        return /\.[jt]s$/.test(entry.name) ? [path.join(dir, entry.name)] : [];
    });
}

function functionName(node: ts.Node): string | undefined {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name) {
        return node.name.getText();
    }
    if ((ts.isFunctionExpression(node) || ts.isArrowFunction(node)) && ts.isVariableDeclaration(node.parent)) {
        return node.parent.name.getText();
    }
    return undefined;
}

/** The names of the functions a node sits in, innermost first. */
function enclosingFunctions(node: ts.Node): string[] {
    const names: string[] = [];
    for (let current = node.parent; current; current = current.parent) {
        const name = functionName(current);
        if (name) {
            names.push(name);
        }
    }
    return names;
}

function overlayDispatchSinks(setup: FunctionLike): string[] {
    const declaration = expectFound(
        findCalls(setup, 'createOverlayDispatch'),
        'createOverlayDispatch() call in the notification store'
    )[0].parent;
    if (!ts.isVariableDeclaration(declaration) || !ts.isObjectBindingPattern(declaration.name)) {
        throw new Error('createOverlayDispatch() is no longer destructured into local functions');
    }
    return declaration.name.elements.map((element) => element.name.getText()).filter((name) => !NOT_SINKS.has(name));
}

/** `if (isResyncing()) { return; }` (or without braces) among the function's own statements. */
function hasResyncReturn(fn: FunctionLike): boolean {
    if (!fn.body || !ts.isBlock(fn.body)) {
        return false;
    }
    return fn.body.statements.some((statement) => {
        if (!ts.isIfStatement(statement) || statement.elseStatement) {
            return false;
        }
        const test = statement.expression;
        const isCheck =
            ts.isCallExpression(test) &&
            ts.isIdentifier(test.expression) &&
            test.expression.text === 'isResyncing' &&
            test.arguments.length === 0;
        const then = statement.thenStatement;
        const returns =
            (ts.isReturnStatement(then) && !then.expression) ||
            (ts.isBlock(then) &&
                then.statements.length === 1 &&
                ts.isReturnStatement(then.statements[0]) &&
                !then.statements[0].expression);
        return isCheck && returns;
    });
}

describe('alert sinks in the notification store', () => {
    const store = parseUpstream('stores/notification/index.js');
    const setup = findStoreSetup(store, 'useNotificationStore');

    it('finds the store setup', () => {
        expect(setup, 'useNotificationStore setup function').toBeDefined();
    });

    it.each(GATED)('%s returns early while the client resyncs', (name) => {
        const fn = findFunction(setup, name);
        expect(fn, `${name} in the notification store`).toBeDefined();
        expect(hasResyncReturn(fn), `${name} has no "if (isResyncing()) return" line`).toBe(true);
    });

    it('takes isResyncing from the fork resync flag', () => {
        expect(importOf(store, 'isResyncing')?.specifier).toMatch(/shared\/utils\/resyncState$/);
    });

    it('reaches every alert sink only through playNoty or playNotyAlarm', () => {
        const sinks = [...DIRECT_SINKS, ...overlayDispatchSinks(setup)];
        const sources = storeFiles(STORE_DIR).map((file) => parseSource(file));
        const outside: string[] = [];
        for (const sink of sinks) {
            const calls = sources.flatMap((source) => findCalls(source, sink));
            expectFound(calls, `calls of ${sink} in src/stores/notification`);
            for (const call of calls) {
                const within = enclosingFunctions(call);
                // A sink's own body may call another sink (playNotyTTS speaks);
                // the outer sink's calls are checked in turn.
                if (!within.some((name) => GATED.includes(name) || sinks.includes(name))) {
                    const file = path.relative(UPSTREAM_SRC, call.getSourceFile().fileName).replaceAll('\\', '/');
                    outside.push(`${sink} at ${file}:${lineOf(call)} (in ${within[0] ?? 'module scope'})`);
                }
            }
        }
        expect(outside).toEqual([]);
    });
});
