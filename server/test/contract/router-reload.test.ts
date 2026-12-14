/**
 * The table reload (`client-web/shims/table-reload.ts`) copies the read half
 * of upstream's Feed and Game Log loaders, leaving out their config writes.
 * This compares each copy with its loader: the same `database.*` calls, with
 * the same arguments and the same conditions choosing between them, after
 * following each local variable back to what it is set from; and the same
 * statements after those calls (what is done with the rows, including the
 * `finally` block). A sync that
 * changes a loader's query then fails here instead of leaving the reload
 * showing a different table from the one the loader would.
 */
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    expectFound,
    findCalls,
    findFunction,
    findStoreSetup,
    type FunctionLike,
    parseSource,
    parseUpstream
} from './scan.ts';

const RELOAD_FILE = path.resolve(import.meta.dirname, '../../../client-web/shims/table-reload.ts');

type Pair = {
    upstreamFile: string;
    store: string;
    loader: string;
    reload: string;
    /**
     * The copy reaches the store's state through the store, `feedStore.feedTable`;
     * upstream reads its own `feedTable.value`.
     */
    storeRefs: [copy: string, upstream: string][];
};

const PAIRS: Pair[] = [
    {
        upstreamFile: 'stores/feed.js',
        store: 'useFeedStore',
        loader: 'feedTableLookup',
        reload: 'reloadFeedTable',
        storeRefs: [
            ['feedStore.feedTable', 'feedTable.value'],
            ['feedStore.feedTableData', 'feedTableData.value']
        ]
    },
    {
        upstreamFile: 'stores/gameLog/index.js',
        store: 'useGameLogStore',
        loader: 'gameLogTableLookup',
        reload: 'lookupGameLogTable',
        storeRefs: [
            ['gameLogStore.gameLogTable', 'gameLogTable.value'],
            ['gameLogStore.gameLogTableData', 'gameLogTableData.value'],
            ['gameLogStore.gameLogIsFriend', 'gameLogIsFriend'],
            ['gameLogStore.gameLogIsFavorite', 'gameLogIsFavorite']
        ]
    }
];

type DatabaseCall = { method: string; args: string[]; conditions: string[] };
type Lookup = { calls: DatabaseCall[]; after: string[] };
type StoreRefs = [string, string][];

function isFunctionNode(node: ts.Node): boolean {
    return (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node)
    );
}

/** An identifier that names a property rather than reading a variable. */
function isPropertyName(node: ts.Identifier): boolean {
    const parent = node.parent;
    return (
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node)
    );
}

/** The function's own declarations of `name`: variables, and elements of a destructuring. */
function localDeclarations(fn: FunctionLike, name: string): (ts.VariableDeclaration | ts.BindingElement)[] {
    const found: (ts.VariableDeclaration | ts.BindingElement)[] = [];
    const visit = (node: ts.Node) => {
        if (node !== fn && isFunctionNode(node)) {
            return;
        }
        if (
            (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) &&
            ts.isIdentifier(node.name) &&
            node.name.text === name
        ) {
            found.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(fn);
    return found;
}

/** `name = value` assignments in the function, outside functions nested in it. */
function assignedValues(fn: FunctionLike, name: string): ts.Expression[] {
    const values: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
        if (node !== fn && isFunctionNode(node)) {
            return;
        }
        if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(node.left) &&
            node.left.text === name
        ) {
            values.push(node.right);
        }
        ts.forEachChild(node, visit);
    };
    visit(fn);
    return values;
}

function isStoreHandle(expression: ts.Expression | undefined): boolean {
    return (
        !!expression &&
        ts.isCallExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        /^use\w+Store$/.test(expression.expression.text)
    );
}

/** What a local variable holds, as text; undefined for a name the function does not declare. */
function expandLocal(identifier: ts.Identifier, fn: FunctionLike, seen: Set<ts.Node>): string | undefined {
    const declarations = localDeclarations(fn, identifier.text);
    if (declarations.length === 0) {
        return undefined;
    }
    if (declarations.length > 1) {
        throw new Error(`${identifier.text} is declared more than once in ${fn.name?.getText() ?? 'a function'}`);
    }
    const [declaration] = declarations;
    if (seen.has(declaration)) {
        return identifier.text;
    }
    seen.add(declaration);
    try {
        if (ts.isBindingElement(declaration)) {
            const holder = declaration.parent.parent;
            if (
                !ts.isVariableDeclaration(holder) ||
                !holder.initializer ||
                !ts.isObjectBindingPattern(declaration.parent)
            ) {
                throw new Error(`cannot follow the destructured ${identifier.text}`);
            }
            const property = (declaration.propertyName ?? declaration.name).getText();
            return `${render(holder.initializer, fn, seen)}.${property}`;
        }
        // A store handle reads the same store as upstream's store-scope handle of the same name.
        if (isStoreHandle(declaration.initializer)) {
            return identifier.text;
        }
        const values = [
            ...(declaration.initializer ? [declaration.initializer] : []),
            ...assignedValues(fn, identifier.text)
        ].map((value) => render(value, fn, seen));
        return values.length === 1 ? values[0] : `(${values.join(' | ')})`;
    } finally {
        seen.delete(declaration);
    }
}

/** The node's tokens, with each local variable replaced by what it holds unless `fn` is null. */
function render(node: ts.Node, fn: FunctionLike | null, seen: Set<ts.Node>): string {
    if (fn && ts.isIdentifier(node) && !isPropertyName(node)) {
        const local = expandLocal(node, fn, seen);
        if (local !== undefined) {
            return local;
        }
    }
    const source = node.getSourceFile();
    const children = node.getChildren(source);
    if (children.length === 0) {
        return node.getText(source);
    }
    return children.map((child) => render(child, fn, seen)).join(' ');
}

function canonical(text: string, storeRefs: StoreRefs = []): string {
    let result = text
        .replace(/\s+/g, ' ')
        .replace(/ ?\. ?/g, '.')
        .replace(/([([]) /g, '$1')
        .replace(/ ([)\],;])/g, '$1')
        .replace(/(\w) \(/g, '$1(')
        .trim();
    for (const [copy, upstream] of storeRefs) {
        result = result.replace(new RegExp(`\\b${copy.replace('.', '\\.')}\\b`, 'g'), upstream);
    }
    return result;
}

/** Each `database.*` call in the function, with its arguments and the conditions it runs under. */
function databaseCalls(fn: FunctionLike, storeRefs: StoreRefs = []): DatabaseCall[] {
    const calls = findCalls(
        fn,
        (call) =>
            ts.isPropertyAccessExpression(call.expression) &&
            ts.isIdentifier(call.expression.expression) &&
            call.expression.expression.text === 'database'
    );
    return calls.map((call) => {
        const text = (node: ts.Node) => canonical(render(node, fn, new Set()), storeRefs);
        const conditions: string[] = [];
        for (
            let child: ts.Node = call, parent = call.parent;
            parent && child !== fn;
            child = parent, parent = parent.parent
        ) {
            if (ts.isConditionalExpression(parent) && child !== parent.condition) {
                conditions.unshift(child === parent.whenTrue ? text(parent.condition) : `!(${text(parent.condition)})`);
            } else if (ts.isIfStatement(parent) && child !== parent.expression) {
                conditions.unshift(
                    child === parent.thenStatement ? text(parent.expression) : `!(${text(parent.expression)})`
                );
            }
        }
        return {
            method: (call.expression as ts.PropertyAccessExpression).name.text,
            args: call.arguments.map(text),
            conditions
        };
    });
}

/**
 * The statements after the last database call, each as its tokens: those
 * after the statement holding the call in its block, then the `finally`
 * block if that block is a `try`. Locals are kept by name here, since the
 * calls' comparison already follows them.
 */
function statementsAfter(fn: FunctionLike, call: ts.CallExpression, storeRefs: StoreRefs = []): string[] {
    // The statement holding the call in the function's body or a `try` block in it.
    const isOuterBlock = (node: ts.Node) =>
        ts.isBlock(node) && (node === fn.body || (ts.isTryStatement(node.parent) && node.parent.tryBlock === node));
    let statement: ts.Node = call;
    while (statement.parent && statement.parent !== fn && !isOuterBlock(statement.parent)) {
        statement = statement.parent;
    }
    const block = statement.parent;
    if (!block || !ts.isBlock(block)) {
        throw new Error('found no block around the database call');
    }
    const text = (node: ts.Node) => canonical(render(node, null, new Set()), storeRefs);
    const after = block.statements.slice(block.statements.indexOf(statement as ts.Statement) + 1).map(text);
    const tryStatement = block.parent;
    if (ts.isTryStatement(tryStatement) && tryStatement.finallyBlock) {
        after.push(`finally ${text(tryStatement.finallyBlock)}`);
    }
    return after;
}

function lookupOf(fn: FunctionLike, what: string, storeRefs: StoreRefs = []): Lookup {
    const calls = expectFound(databaseCalls(fn, storeRefs), `database calls in ${what}`);
    const last = findCalls(
        fn,
        (call) =>
            ts.isPropertyAccessExpression(call.expression) &&
            ts.isIdentifier(call.expression.expression) &&
            call.expression.expression.text === 'database'
    ).at(-1);
    return { calls, after: expectFound(statementsAfter(fn, last, storeRefs), `statements after the query in ${what}`) };
}

function upstreamCalls(pair: Pair): Lookup {
    const setup = findStoreSetup(parseUpstream(pair.upstreamFile), pair.store);
    if (!setup) {
        throw new Error(`found no ${pair.store} in ${pair.upstreamFile}`);
    }
    const loader = findFunction(setup, pair.loader);
    if (!loader) {
        throw new Error(`found no ${pair.loader} in ${pair.upstreamFile}`);
    }
    return lookupOf(loader, pair.loader);
}

function reloadCalls(pair: Pair, source: ts.SourceFile): Lookup {
    const reload = findFunction(source, pair.reload);
    if (!reload) {
        throw new Error(`found no ${pair.reload} in ${source.fileName}`);
    }
    return lookupOf(reload, pair.reload, pair.storeRefs);
}

function parseText(text: string): ts.SourceFile {
    return ts.createSourceFile(RELOAD_FILE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

describe('table reload matches the upstream loaders', () => {
    const copy = parseSource(RELOAD_FILE);

    for (const pair of PAIRS) {
        it(`${pair.reload} queries and handles the rows as ${pair.loader} does`, () => {
            expect(reloadCalls(pair, copy)).toEqual(upstreamCalls(pair));
        });
    }

    it('follows locals back to the store state they read', () => {
        const [, lookup] = upstreamCalls(PAIRS[0]).calls;
        expect(lookup.method).toBe('lookupFeedDatabase');
        expect(lookup.args[1]).toBe('([] | Array.from(friendStore.localFavoriteFriends.values()))');
        expect(lookup.args[3]).toBe('feedTable.value.excludedUserIds');
        expect(lookup.conditions).toEqual([
            '!(feedTable.value.search.trim() || feedTable.value.dateFrom || feedTable.value.dateTo)'
        ]);
    });

    it('fails when an argument in the copy changes', () => {
        const text = copy.getFullText();
        const changed = text.replace('vipList, undefined, excludedUserIds', 'vipList, 0, excludedUserIds');
        expect(changed).not.toBe(text);
        expect(reloadCalls(PAIRS[0], parseText(changed))).not.toEqual(upstreamCalls(PAIRS[0]));
    });

    it('fails when a local the copy passes is set differently', () => {
        const text = copy.getFullText();
        const changed = text.replace(
            'const search = gameLogStore.gameLogTable.search.trim();',
            'const search = gameLogStore.gameLogTable.search;'
        );
        expect(changed).not.toBe(text);
        expect(reloadCalls(PAIRS[1], parseText(changed))).not.toEqual(upstreamCalls(PAIRS[1]));
    });

    it('compares the statements after the query', () => {
        expect(upstreamCalls(PAIRS[1]).after).toEqual([
            'for(const row of rows) { row.isFriend = gameLogIsFriend(row); row.isFavorite = gameLogIsFavorite(row); }',
            'gameLogTableData.value = rows;',
            'finally { gameLogTable.value.loading = false; }'
        ]);
    });

    const afterMutations: [name: string, pair: Pair, from: string, to: string][] = [
        ['a row flag', PAIRS[1], 'row.isFavorite = gameLogStore.gameLogIsFavorite(row);', 'row.isFavorite = false;'],
        ['the row loop', PAIRS[1], 'for (const row of rows) {', 'for (const row of rows.slice(1)) {'],
        [
            'a filter',
            PAIRS[1],
            'gameLogStore.gameLogTableData = rows;',
            'gameLogStore.gameLogTableData = rows.filter((row) => row.isFriend);'
        ],
        [
            'an early return',
            PAIRS[0],
            'feedStore.feedTableData = [];',
            'if (rows.length === 0) {\n            return;\n        }\n        feedStore.feedTableData = [];'
        ],
        ['the assignment', PAIRS[0], '[...feedStore.feedTableData, ...rows]', '[...rows, ...feedStore.feedTableData]'],
        ['the finally block', PAIRS[0], 'feedStore.feedTable.loading = false;', 'feedStore.feedTable.loading = true;']
    ];
    for (const [name, pair, from, to] of afterMutations) {
        it(`fails when ${name} after the query changes`, () => {
            const text = copy.getFullText();
            const changed = text.replace(from, to);
            expect(changed).not.toBe(text);
            expect(reloadCalls(pair, parseText(changed))).not.toEqual(upstreamCalls(pair));
        });
    }

    it('fails when a function or its database calls are missing', () => {
        expect(() => reloadCalls({ ...PAIRS[0], reload: 'noSuchReload' }, copy)).toThrow(/found no noSuchReload/);
        expect(() => reloadCalls(PAIRS[0], parseText('export async function reloadFeedTable() {}'))).toThrow(
            /found no database calls/
        );
        expect(() => upstreamCalls({ ...PAIRS[0], loader: 'noSuchLoader' })).toThrow(/found no noSuchLoader/);
    });
});
