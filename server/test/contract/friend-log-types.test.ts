/**
 * The friend-log entry types upstream writes with `addFriendLogHistory` are
 * the ones the database manifest's by-argument rule names
 * (`shared/protocol/db-manifest.ts`): a new type would be refused over RPC,
 * so it fails here first, and someone decides whether a client may write it.
 * `addFriendLogHistoryArray` is pinned to its one caller, the legacy
 * friend-log import, which is why it may stay a client's write.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { FRIEND_LOG_TYPES_DERIVED, FRIEND_LOG_TYPES_FROM_CLIENT } from '../../../shared/protocol/db-manifest.ts';
import { expectFound, findCalls, lineOf, parseSource, UPSTREAM_SRC } from './scan.ts';

function sourceFiles(pattern: RegExp): string[] {
    return readdirSync(UPSTREAM_SRC, { recursive: true, encoding: 'utf8' })
        .filter((name) => pattern.test(name) && !/\.(test|spec)\./.test(name))
        .map((name) => path.join(UPSTREAM_SRC, name));
}

const SCRIPT_FILES = sourceFiles(/\.(js|ts)$/);
const VUE_FILES = sourceFiles(/\.vue$/);

function where(node: ts.Node): string {
    return `${path.relative(UPSTREAM_SRC, node.getSourceFile().fileName).replaceAll('\\', '/')}:${lineOf(node)}`;
}

function enclosingFunction(node: ts.Node): ts.SignatureDeclaration | undefined {
    for (let current = node.parent; current; current = current.parent) {
        if (ts.isFunctionLike(current)) {
            return current;
        }
    }
    return undefined;
}

function functionName(fn: ts.SignatureDeclaration): string | undefined {
    if (fn.name && ts.isIdentifier(fn.name)) {
        return fn.name.text;
    }
    const parent = fn.parent;
    return parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
}

/** The declaration of `name` visible from `from`: the nearest scope's variable, parameter or destructured binding. */
function declarationOf(name: string, from: ts.Node): ts.VariableDeclaration | ts.BindingElement | undefined {
    for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
        if (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope) && !ts.isBlock(scope)) {
            continue;
        }
        let found: ts.VariableDeclaration | ts.BindingElement | undefined;
        const visit = (node: ts.Node) => {
            if (found || (node !== scope && ts.isFunctionLike(node) && !ts.isParameter(node))) {
                return;
            }
            if (
                (ts.isVariableDeclaration(node) || ts.isBindingElement(node)) &&
                ts.isIdentifier(node.name) &&
                node.name.text === name
            ) {
                found = node;
                return;
            }
            ts.forEachChild(node, visit);
        };
        if (ts.isFunctionLike(scope)) {
            scope.parameters.forEach(visit);
        } else {
            ts.forEachChild(scope, visit);
        }
        if (found) {
            return found;
        }
    }
    return undefined;
}

/** The object literal an argument is, or the one a local variable was set to. */
function objectOf(expression: ts.Expression): ts.ObjectLiteralExpression {
    if (ts.isObjectLiteralExpression(expression)) {
        return expression;
    }
    if (ts.isIdentifier(expression)) {
        const declaration = declarationOf(expression.text, expression);
        if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
            return objectOf(declaration.initializer);
        }
    }
    throw new Error(`cannot follow the friend-log entry at ${where(expression)}`);
}

function propertyValue(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const property of object.properties) {
        if (ts.isPropertyAssignment(property) && property.name.getText() === name) {
            return property.initializer;
        }
        if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) {
            return property.name;
        }
    }
    return undefined;
}

/**
 * Every string `value` can be: a literal, a constant, or a destructured
 * option's default and what the function's callers in the same file pass for it.
 */
function stringsOf(value: ts.Expression): string[] {
    if (ts.isStringLiteralLike(value)) {
        return [value.text];
    }
    if (!ts.isIdentifier(value)) {
        throw new Error(`cannot follow the friend-log type at ${where(value)}`);
    }
    const declaration = declarationOf(value.text, value);
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer) {
        return stringsOf(declaration.initializer);
    }
    if (declaration && ts.isBindingElement(declaration) && declaration.initializer) {
        const parameter = declaration.parent.parent;
        const fn = ts.isParameter(parameter) ? parameter.parent : undefined;
        const name = fn && ts.isFunctionLike(fn) ? functionName(fn) : undefined;
        if (fn && name && ts.isParameter(parameter)) {
            const index = fn.parameters.indexOf(parameter);
            const passed = findCalls(value.getSourceFile(), name).flatMap((call) => {
                const argument = call.arguments[index];
                const given =
                    argument && ts.isObjectLiteralExpression(argument)
                        ? propertyValue(argument, value.text)
                        : undefined;
                return given ? stringsOf(given) : [];
            });
            return [...stringsOf(declaration.initializer), ...passed];
        }
    }
    throw new Error(`cannot follow the friend-log type ${value.text} at ${where(value)}`);
}

function calls(callee: string): ts.CallExpression[] {
    return SCRIPT_FILES.flatMap((file) => findCalls(parseSource(file), callee));
}

describe('friend-log types', () => {
    it('are only written from script files the scan reads', () => {
        const inVue = VUE_FILES.filter((file) => /\baddFriendLogHistory(Array)?\(/.test(readFileSync(file, 'utf8')));
        expect(inVue).toEqual([]);
    });

    it('reach addFriendLogHistory only as types the manifest names, and every named one is still written', () => {
        const found = expectFound(calls('database.addFriendLogHistory'), 'addFriendLogHistory calls').flatMap(
            (call) => {
                const type = propertyValue(objectOf(call.arguments[0]), 'type');
                if (!type) {
                    throw new Error(`a friend-log entry with no type at ${where(call)}`);
                }
                return stringsOf(type);
            }
        );
        const named = [...FRIEND_LOG_TYPES_DERIVED, ...FRIEND_LOG_TYPES_FROM_CLIENT];
        expect([...new Set(found)].filter((type) => !named.includes(type))).toEqual([]);
        expect(named.filter((type) => !found.includes(type))).toEqual([]);
    });

    it('keeps addFriendLogHistoryArray to its one caller, the legacy friend-log import', () => {
        const callers = expectFound(calls('database.addFriendLogHistoryArray'), 'addFriendLogHistoryArray calls').map(
            (call) => {
                const fn = enclosingFunction(call);
                return `${path.relative(UPSTREAM_SRC, call.getSourceFile().fileName).replaceAll('\\', '/')} ${fn ? functionName(fn) : '?'}`;
            }
        );
        expect(callers).toEqual(['stores/friend.js migrateFriendLog']);
    });
});
