/**
 * Every `watch` in `vrcx-patched/src/stores/**` whose source reads a settings store
 * acts when a setting is applied from outside, on the server or on another
 * client, as it would after a person's change. Each is listed here with its
 * decision; a new one fails until it is decided, and a listed one upstream
 * removed fails until it is dropped.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { expectFound, parseSource, UPSTREAM_SRC } from './scan.ts';

/** `file: source` (whitespace collapsed) to the decision. */
const DECIDED: Record<string, string> = {
    'stores/friend.js: () => appearanceSettingsStore.sidebarSortMethods':
        'rebuildSortedFriends: local work only, harmless on the server and on a client',
    'stores/notification/index.js: () => notificationsSettingsStore.inventoryBundleNotifications':
        'checkInventoryBundles when turned on: the server runs it, and its result reaches clients',
    'stores/notification/index.js: () => notificationsSettingsStore.freeStoreItemNotifications':
        'checkFreeStoreItems when turned on: the server runs it, and its result reaches clients',
    'stores/ui.js: () => trayDotSettings.rules':
        'updateTrayIconNotify: the ui store is aliased on the server, so it acts on a client only'
};

function storeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : storeFiles(full);
        }
        return /\.(js|ts)$/.test(entry.name) && !/\.test\.(js|ts)$/.test(entry.name) ? [full] : [];
    });
}

/** Names bound to a settings store in a file: `const x = useXSettingsStore()` and destructured refs of one. */
function settingsBindings(source: ts.SourceFile): Set<string> {
    const names = new Set<string>();
    const visit = (node: ts.Node) => {
        if (
            ts.isVariableDeclaration(node) &&
            node.initializer &&
            /use\w*SettingsStore\(/.test(node.initializer.getText(source))
        ) {
            const collect = (name: ts.BindingName) => {
                if (ts.isIdentifier(name)) {
                    names.add(name.text);
                } else {
                    for (const element of name.elements) {
                        if (ts.isBindingElement(element)) {
                            collect(element.name);
                        }
                    }
                }
            };
            collect(node.name);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return names;
}

function settingsWatchers(): string[] {
    const found: string[] = [];
    for (const file of storeFiles(path.join(UPSTREAM_SRC, 'stores'))) {
        const source = parseSource(file);
        const bindings = settingsBindings(source);
        if (bindings.size === 0) {
            continue;
        }
        const relative = path.relative(UPSTREAM_SRC, file).split(path.sep).join('/');
        const visit = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === 'watch' &&
                node.arguments[0] !== undefined
            ) {
                const sourceArg = node.arguments[0];
                const reads = (n: ts.Node): boolean =>
                    (ts.isIdentifier(n) && bindings.has(n.text)) ||
                    ts.forEachChild(n, (child) => reads(child) || undefined) === true;
                if (reads(sourceArg)) {
                    found.push(`${relative}: ${sourceArg.getText(source).replace(/\s+/g, ' ')}`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

describe('watchers on settings fields', () => {
    const found = expectFound(settingsWatchers(), 'watch calls on a settings store');

    it('has a decision for each', () => {
        expect(found.filter((watcher) => !(watcher in DECIDED))).toEqual([]);
    });

    it('lists none upstream no longer has', () => {
        expect(Object.keys(DECIDED).filter((watcher) => !found.includes(watcher))).toEqual([]);
    });
});
