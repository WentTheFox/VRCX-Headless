/**
 * While a client rebuilds its state after a gap in the sync stream, it must
 * raise no alerts for the events it catches up on. The `resync-alert-mute`
 * patch makes `playNoty` and `playNotyAlarm` return early while the resync
 * flag is set; that only works while every alarm, window flash, speech call
 * and toast or overlay notification in the app goes through one of them.
 * This test fails when upstream adds an alert path around them, renames or
 * removes them, or a sync drops the early return.
 *
 * It follows wrappers: a function that calls a sink is a sink itself, and its
 * own callers are checked in turn, until each path ends in `playNoty`,
 * `playNotyAlarm` or an allowed caller. `.vue` files are not parsed; none
 * calls a sink today, and a wrapper with no parsed caller fails the test.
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

const GATED = ['playNoty', 'playNotyAlarm'];
// What reaches the user: sound, a window flash, speech, desktop toasts and
// the VR overlays. The overlay dispatch's members are added from the store's
// own `createOverlayDispatch()` destructuring.
const DIRECT_SINKS = [
    'playNotificationAlarm',
    'flashWindow',
    'speak',
    'speechSynthesis.speak',
    'playNotyTTS',
    'AppApi.XSNotification',
    'AppApi.OVRTNotification',
    'AppApi.DesktopNotification',
    'window.electron.desktopNotification'
];
// The in-VR notification; the overlay's other functions update feeds and counters.
const OVERLAY_NOTY = "ExecuteVrOverlayFunction('playNoty')";
// Today's deepest path is speechSynthesis.speak -> speak -> playNotyTTS -> playNoty.
const MAX_WRAPPERS = 3;
// Fetches a picture for a toast; raises nothing itself.
const NOT_SINKS = new Set(['notySaveImage']);
// Alerts that are not about events, so a resync never replays them: the
// two-factor prompts and a failed auto-login need the user at sign-in, and
// the settings page's speech previews run when the user changes a setting.
const ALLOWED_CALLERS = new Set([
    'stores/auth.js promptTOTP',
    'stores/auth.js promptEmailOTP',
    'coordinators/authAutoLoginCoordinator.js runHandleAutoLoginFlow',
    'stores/settings/notifications.js changeTTSVoice',
    'stores/settings/notifications.js saveNotificationTTS',
    'stores/settings/notifications.js testNotificationTTS'
]);

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : sourceFiles(path.join(dir, entry.name));
        }
        return /\.[jt]s$/.test(entry.name) && !/\.(test|spec|d)\.[jt]s$/.test(entry.name)
            ? [path.join(dir, entry.name)]
            : [];
    });
}

function relative(source: ts.SourceFile): string {
    return path.relative(UPSTREAM_SRC, source.fileName).replaceAll('\\', '/');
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

function isOverlayNoty(call: ts.CallExpression): boolean {
    const callee = call.expression;
    const first = call.arguments[0];
    return (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'ExecuteVrOverlayFunction' &&
        !!first &&
        ts.isStringLiteralLike(first) &&
        first.text === 'playNoty'
    );
}

function callsOf(source: ts.SourceFile, sink: string): ts.CallExpression[] {
    return findCalls(source, sink === OVERLAY_NOTY ? isOverlayNoty : sink);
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

/** `if (isResyncing()) { return; }` (or without braces) as the function's first statement. */
function hasResyncReturn(fn: FunctionLike): boolean {
    if (!fn.body || !ts.isBlock(fn.body)) {
        return false;
    }
    const statement = fn.body.statements[0];
    if (!statement || !ts.isIfStatement(statement) || statement.elseStatement) {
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
}

describe('alert sinks', () => {
    const store = parseUpstream('stores/notification/index.js');
    const setup = findStoreSetup(store, 'useNotificationStore');

    it('finds the notification store setup', () => {
        expect(setup, 'useNotificationStore setup function').toBeDefined();
    });

    it.each(GATED)('%s returns early while the client resyncs, before anything else', (name) => {
        const fn = findFunction(setup, name);
        expect(fn, `${name} in the notification store`).toBeDefined();
        expect(hasResyncReturn(fn), `${name} does not start with "if (isResyncing()) return"`).toBe(true);
    });

    it('takes isResyncing from the fork resync flag', () => {
        expect(importOf(store, 'isResyncing')?.specifier).toMatch(/shared\/utils\/resyncState$/);
    });

    it('reaches every alert sink only through playNoty or playNotyAlarm', () => {
        const sources = sourceFiles(UPSTREAM_SRC).map((file) => parseSource(file));
        const roots = [...DIRECT_SINKS, OVERLAY_NOTY, ...overlayDispatchSinks(setup)];
        // Each sink with the chain of sinks it wraps, innermost last.
        const chains = new Map(roots.map((root) => [root, [root]]));
        const pending = [...roots];
        const outside: string[] = [];
        while (pending.length > 0) {
            const sink = pending.shift();
            const chain = chains.get(sink);
            const calls = sources.flatMap((source) => callsOf(source, sink));
            if (roots.includes(sink)) {
                expectFound(calls, `calls of ${sink} in src/`);
            } else if (calls.length === 0) {
                outside.push(`${chain.join(' -> ')} has no caller in src/**/*.{js,ts}`);
            }
            for (const call of calls) {
                const within = enclosingFunctions(call);
                const file = relative(call.getSourceFile());
                const inner = within[0];
                if (
                    within.some((name) => GATED.includes(name) || name === sink) ||
                    (inner && chains.has(inner)) ||
                    (inner && ALLOWED_CALLERS.has(`${file} ${inner}`))
                ) {
                    continue;
                }
                const where = `${file}:${lineOf(call)}`;
                if (!inner) {
                    outside.push(`${chain.join(' -> ')} called at module scope, ${where}`);
                } else if (chain.length > MAX_WRAPPERS) {
                    // Deeper than any real alert path: report it here rather than every caller above.
                    outside.push(
                        `${[inner, ...chain].join(' -> ')} at ${where} is not inside playNoty or playNotyAlarm`
                    );
                } else {
                    // A wrapper: its own callers must be gated in turn.
                    chains.set(inner, [inner, ...chain]);
                    pending.push(inner);
                }
            }
        }
        expect(outside).toEqual([]);
    });
});
