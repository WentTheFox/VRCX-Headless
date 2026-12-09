/**
 * The parser the contract tests read source with. Every helper that returns a
 * list is meant to be used through `expectFound`, so a scan that stops seeing
 * what it looks for fails instead of passing on nothing.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export const UPSTREAM_SRC = path.resolve(import.meta.dirname, '../../../vrcx/src');

export type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;

function scriptKind(filePath: string): ts.ScriptKind {
    if (/\.[cm]?ts$/.test(filePath)) {
        return ts.ScriptKind.TS;
    }
    return ts.ScriptKind.JS;
}

/** Parses a file; throws if it is missing, so a moved file fails the scan. */
export function parseSource(filePath: string): ts.SourceFile {
    if (!existsSync(filePath)) {
        throw new Error(`cannot scan ${filePath}: no such file`);
    }
    return ts.createSourceFile(
        filePath,
        readFileSync(filePath, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        scriptKind(filePath)
    );
}

/** Parses `vrcx/src/<relPath>` as `vrcx:apply` leaves it, patches applied. */
export function parseUpstream(relPath: string): ts.SourceFile {
    return parseSource(path.join(UPSTREAM_SRC, relPath));
}

/** The 1-based line a node starts on. */
export function lineOf(node: ts.Node): number {
    const source = node.getSourceFile();
    return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

/** Returns the list, or throws "found no <what>" when it is empty. */
export function expectFound<T>(list: T[], what: string): T[] {
    if (list.length === 0) {
        throw new Error(`found no ${what}`);
    }
    return list;
}

function isFunctionLike(node: ts.Node | undefined): node is FunctionLike {
    return (
        !!node &&
        (ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node))
    );
}

function nameText(name: ts.Node | undefined): string | undefined {
    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isPrivateIdentifier(name))) {
        return name.text;
    }
    return undefined;
}

/**
 * The first function named `name` under `scope`, in source order: a function
 * declaration, a `const name = () => …` or `function` expression, or a method
 * of an object literal or class.
 */
export function findFunction(scope: ts.Node, name: string): FunctionLike | undefined {
    let found: FunctionLike | undefined;
    const visit = (node: ts.Node) => {
        if (found) {
            return;
        }
        if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && nameText(node.name) === name) {
            found = node;
            return;
        }
        if (
            (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
            nameText(node.name) === name &&
            isFunctionLike(node.initializer)
        ) {
            found = node.initializer;
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(scope);
    return found;
}

/** The function's own `return` statements, not those of functions inside it. */
function ownReturns(fn: FunctionLike): ts.Expression[] {
    if (!fn.body) {
        return [];
    }
    if (!ts.isBlock(fn.body)) {
        return [fn.body];
    }
    const returns: ts.Expression[] = [];
    const visit = (node: ts.Node) => {
        if (isFunctionLike(node) || ts.isClassLike(node)) {
            return;
        }
        if (ts.isReturnStatement(node) && node.expression) {
            returns.push(node.expression);
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
    return returns;
}

/**
 * The members of the object literal a function returns, such as a store's
 * setup function or a composable: name to value (the identifier, for a
 * shorthand member).
 */
export function returnedMembers(fn: FunctionLike): Map<string, ts.Expression> {
    const members = new Map<string, ts.Expression>();
    for (let returned of ownReturns(fn)) {
        while (ts.isParenthesizedExpression(returned)) {
            returned = returned.expression;
        }
        if (!ts.isObjectLiteralExpression(returned)) {
            continue;
        }
        for (const member of returned.properties) {
            if (ts.isShorthandPropertyAssignment(member)) {
                members.set(member.name.text, member.name);
            } else if (ts.isPropertyAssignment(member) && nameText(member.name)) {
                members.set(nameText(member.name), member.initializer);
            } else if (ts.isMethodDeclaration(member) && nameText(member.name)) {
                members.set(nameText(member.name), member as unknown as ts.Expression);
            }
        }
    }
    return members;
}

/** The setup function of `export const <name> = defineStore(id, () => { … })`. */
export function findStoreSetup(source: ts.SourceFile, storeName: string): FunctionLike | undefined {
    for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            const init = declaration.initializer;
            if (
                nameText(declaration.name) === storeName &&
                init &&
                ts.isCallExpression(init) &&
                ts.isIdentifier(init.expression) &&
                init.expression.text === 'defineStore'
            ) {
                const setup = init.arguments.find((argument) => isFunctionLike(argument));
                return setup as FunctionLike | undefined;
            }
        }
    }
    return undefined;
}

/** `./x` from `source` to a file path, trying upstream's extensionless forms. */
export function resolveImport(source: ts.SourceFile, specifier: string): string | undefined {
    let base: string;
    if (specifier.startsWith('@/')) {
        base = path.join(UPSTREAM_SRC, specifier.slice(2));
    } else if (specifier.startsWith('.')) {
        base = path.resolve(path.dirname(source.fileName), specifier);
    } else {
        return undefined;
    }
    return [base, `${base}.js`, `${base}.ts`, path.join(base, 'index.js'), path.join(base, 'index.ts')].find(
        (candidate) => existsSync(candidate) && statSync(candidate).isFile()
    );
}

/** The module and export a local name was imported as, if it was. */
export function importOf(
    source: ts.SourceFile,
    localName: string
): { specifier: string; exported: string } | undefined {
    for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
            continue;
        }
        const clause = statement.importClause;
        const specifier = statement.moduleSpecifier.text;
        if (clause?.name?.text === localName) {
            return { specifier, exported: 'default' };
        }
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
                if (element.name.text === localName) {
                    return { specifier, exported: (element.propertyName ?? element.name).text };
                }
            }
        }
    }
    return undefined;
}
