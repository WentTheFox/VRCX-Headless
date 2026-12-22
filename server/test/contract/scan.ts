/**
 * The parser the contract tests read source with. Every helper that returns a
 * list is meant to be used through `expectFound`, so a scan that stops seeing
 * what it looks for fails instead of passing on nothing. Where it cannot tell
 * where a value comes from, it answers `unknown`, never `constant`.
 *
 * The client RPC access-list scan (`server/test/rpc-client-calls.test.ts`)
 * does not use it: one of its sources is page script held in a string
 * (`server/src/api-keys-page.ts`) and others are `.vue` files, which a
 * parser of the file would not see into.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

export const UPSTREAM_SRC = path.resolve(import.meta.dirname, '../../../vrcx-patched/src');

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

/** Parses `vrcx-patched/src/<relPath>` as `vrcx:apply` leaves it, patches applied. */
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
                return setup;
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

/** Visits `scope`'s nodes, not those inside functions nested in it. */
function forEachOwnNode(scope: ts.Node, visit: (node: ts.Node) => void) {
    const walk = (node: ts.Node) => {
        visit(node);
        if (!isFunctionLike(node)) {
            ts.forEachChild(node, walk);
        }
    };
    ts.forEachChild(scope, walk);
}

/** The labels of the `switch` statements in a function, as written (`'a'` gives `a`). */
export function findCaseLabels(fn: ts.Node): string[] {
    const labels: string[] = [];
    forEachOwnNode(fn, (node) => {
        if (ts.isCaseClause(node)) {
            const label = node.expression;
            labels.push(ts.isStringLiteralLike(label) || ts.isNumericLiteral(label) ? label.text : label.getText());
        }
    });
    return labels;
}

/**
 * Calls under `scope`. A string matches the callee as written
 * (`database.addGamelog`), or, with no dot in it, a bare call or any method
 * of that name (`applyUser` matches `applyUser(…)` and `x.applyUser(…)`).
 */
export function findCalls(
    scope: ts.Node,
    callee: string | ((call: ts.CallExpression) => boolean)
): ts.CallExpression[] {
    const matches =
        typeof callee === 'function'
            ? callee
            : (call: ts.CallExpression) => {
                  const expression = call.expression;
                  if (expression.getText() === callee) {
                      return true;
                  }
                  return (
                      !callee.includes('.') &&
                      ((ts.isIdentifier(expression) && expression.text === callee) ||
                          (ts.isPropertyAccessExpression(expression) && expression.name.text === callee))
                  );
              };
    const calls: ts.CallExpression[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && matches(node)) {
            calls.push(node);
        }
        ts.forEachChild(node, visit);
    };
    visit(scope);
    return calls;
}

const GLOBAL_HOLDERS = new Set(['window', 'globalThis', 'self']);

/** `X`, `window.X`, `globalThis.X` or `self.X`. */
function isGlobalReference(node: ts.Expression, name: string): boolean {
    while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
        node = node.expression;
    }
    if (ts.isIdentifier(node)) {
        return node.text === name;
    }
    return (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === name &&
        ts.isIdentifier(node.expression) &&
        GLOBAL_HOLDERS.has(node.expression.text)
    );
}

/**
 * Calls of a global object's methods, `AppApi.X(…)` for `objectName`
 * `AppApi`: through `window.`, `globalThis.` or `self.`, and through a local
 * alias (`const api = window.AppApi`) in the scope that declares it.
 * Computed access with a non-literal key (`AppApi[name]()`) and
 * destructuring (`const { Get } = LogWatcher`) are not seen.
 */
export function findMemberCalls(scope: ts.Node, objectName: string): { method: string; call: ts.CallExpression }[] {
    const aliases = new Map<string, ts.Node>();
    const collectAliases = (node: ts.Node) => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.initializer &&
            isGlobalReference(node.initializer, objectName)
        ) {
            aliases.set(node.name.text, enclosingScope(node));
        }
        ts.forEachChild(node, collectAliases);
    };
    collectAliases(scope);

    const isHolder = (expression: ts.Expression): boolean => {
        if (isGlobalReference(expression, objectName)) {
            return true;
        }
        if (!ts.isIdentifier(expression) || !aliases.has(expression.text)) {
            return false;
        }
        const aliasScope = aliases.get(expression.text);
        for (let node: ts.Node = expression; node; node = node.parent) {
            if (node === aliasScope) {
                return true;
            }
        }
        return false;
    };

    const found: { method: string; call: ts.CallExpression }[] = [];
    for (const call of findCalls(scope, () => true)) {
        const callee = call.expression;
        if (ts.isPropertyAccessExpression(callee) && isHolder(callee.expression)) {
            found.push({ method: callee.name.text, call });
        } else if (
            ts.isElementAccessExpression(callee) &&
            ts.isStringLiteralLike(callee.argumentExpression) &&
            isHolder(callee.expression)
        ) {
            found.push({ method: callee.argumentExpression.text, call });
        }
    }
    return found;
}

/** The function, or the file, a declaration belongs to. */
function enclosingScope(node: ts.Node): ts.Node {
    for (let current = node.parent; current; current = current.parent) {
        if (isFunctionLike(current) || ts.isSourceFile(current)) {
            return current;
        }
    }
    return node.getSourceFile();
}

/**
 * Where a value comes from:
 * - `constant`: literals, and values built only from them, including the
 * name of a bound `@parameter` with a counter or array index in it
 * - `dbVars`: a member of `dbVars`, the table prefix and size settings
 * - `parameter`: a parameter of the function it is used in or one around it,
 * or a field or element of one
 * - `call`: the result of a call it does not follow
 * - `unknown`: anything else, such as an import or a global
 * A value built from several takes the first of parameter, unknown, call,
 * dbVars and constant it contains, so a parameter anywhere in it shows.
 */
export type Trace =
    | { kind: 'constant' }
    | { kind: 'dbVars' }
    | { kind: 'parameter'; name: string; node: ts.Node }
    | { kind: 'call'; node: ts.Node }
    | { kind: 'unknown'; node: ts.Node };

const TRACE_ORDER: Trace['kind'][] = ['parameter', 'unknown', 'call', 'dbVars', 'constant'];
const CONSTANT: Trace = { kind: 'constant' };

function combine(traces: Trace[]): Trace {
    let best: Trace = CONSTANT;
    for (const trace of traces) {
        if (TRACE_ORDER.indexOf(trace.kind) < TRACE_ORDER.indexOf(best.kind)) {
            best = trace;
        }
    }
    return best;
}

/**
 * Array methods whose callback's second parameter is the element's index.
 * Not `forEach`: on a Map it is the key, which can be anything.
 */
const INDEXED_CALLBACKS = new Set(['map', 'flatMap', 'filter', 'some', 'every', 'find', 'findIndex']);
/** Methods whose result is built from the receiver (and their arguments). */
const RECEIVER_METHODS = new Set([
    'join',
    'slice',
    'concat',
    'filter',
    'sort',
    'reverse',
    'trim',
    'toString',
    'toLowerCase',
    'toUpperCase'
]);
/** Methods that leave the receiver's contents as they were; `push` and `unshift` are traced. */
const NON_MUTATING_METHODS = new Set([
    ...RECEIVER_METHODS,
    'map',
    'flatMap',
    'forEach',
    'some',
    'every',
    'find',
    'findIndex',
    'includes',
    'indexOf',
    'lastIndexOf',
    'at',
    'keys',
    'values',
    'entries',
    'has',
    'get',
    'reduce',
    'startsWith',
    'endsWith',
    'replace',
    'replaceAll',
    'split',
    'substring',
    'padStart',
    'padEnd',
    'toFixed'
]);

function isIndexParameter(parameter: ts.ParameterDeclaration): boolean {
    const fn = parameter.parent;
    const call = fn.parent;
    return (
        fn.parameters.indexOf(parameter) === 1 &&
        (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) &&
        ts.isCallExpression(call) &&
        call.arguments[0] === fn &&
        ts.isPropertyAccessExpression(call.expression) &&
        INDEXED_CALLBACKS.has(call.expression.name.text)
    );
}

function bindsName(name: ts.BindingName, text: string): boolean {
    if (ts.isIdentifier(name)) {
        return name.text === text;
    }
    return name.elements.some((element) => !ts.isOmittedExpression(element) && bindsName(element.name, text));
}

type Binding = { parameter: ts.ParameterDeclaration } | { declaration: ts.VariableDeclaration; scope: ts.Node };

function isBlockScope(node: ts.Node): boolean {
    return (
        ts.isBlock(node) ||
        ts.isSourceFile(node) ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isCaseBlock(node) ||
        ts.isCatchClause(node) ||
        isFunctionLike(node)
    );
}

/** The node a declaration is visible in: its block for `let` and `const`, its function for `var`. */
function scopeOfDeclaration(declaration: ts.VariableDeclaration): ts.Node {
    const list = declaration.parent;
    if (ts.isCatchClause(list)) {
        return list;
    }
    const isVar = ts.isVariableDeclarationList(list) && !(list.flags & ts.NodeFlags.BlockScoped);
    for (let current: ts.Node = list.parent; current; current = current.parent) {
        if (isVar ? isFunctionLike(current) || ts.isSourceFile(current) : isBlockScope(current)) {
            return current;
        }
    }
    return declaration.getSourceFile();
}

/** The parameter or variable an identifier reads: the nearest scope, block by block, that declares it. */
function resolveBinding(identifier: ts.Identifier): Binding | undefined {
    for (let scope: ts.Node = identifier.parent; scope; scope = scope.parent) {
        if (!isBlockScope(scope)) {
            continue;
        }
        if (isFunctionLike(scope)) {
            const parameter = scope.parameters.find((item) => bindsName(item.name, identifier.text));
            if (parameter) {
                return { parameter };
            }
        }
        let declaration: ts.VariableDeclaration | undefined;
        const visit = (node: ts.Node) => {
            if (declaration || (node !== scope && isFunctionLike(node))) {
                return;
            }
            if (
                ts.isVariableDeclaration(node) &&
                bindsName(node.name, identifier.text) &&
                scopeOfDeclaration(node) === scope
            ) {
                declaration = node;
                return;
            }
            ts.forEachChild(node, visit);
        };
        visit(scope);
        if (declaration) {
            return { declaration, scope };
        }
    }
    return undefined;
}

const ASSIGNMENTS = new Set([
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken
]);

function isNamed(node: ts.Node, name: string): boolean {
    return ts.isIdentifier(node) && node.text === name;
}

function mentions(node: ts.Node, name: string): boolean {
    return isNamed(node, name) || !!ts.forEachChild(node, (child) => mentions(child, name) || undefined);
}

/**
 * What a variable is set to after its declaration: assignments, and `push`
 * and `unshift` arguments. `mutated` is a change it cannot follow, such as
 * an element or property write, a destructuring assignment or a mutating
 * method (`splice`, `fill`, `set`); the value is then unknown.
 */
function laterValues(name: string, scope: ts.Node): { values: ts.Expression[]; mutated?: ts.Node } {
    const values: ts.Expression[] = [];
    let mutated: ts.Node | undefined;
    const visit = (node: ts.Node) => {
        if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
        ) {
            const left = node.left;
            if (isNamed(left, name) && ASSIGNMENTS.has(node.operatorToken.kind)) {
                values.push(node.right);
            } else if (
                (ts.isElementAccessExpression(left) || ts.isPropertyAccessExpression(left)) &&
                isNamed(left.expression, name)
            ) {
                mutated ??= node;
            } else if (
                (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) &&
                mentions(left, name)
            ) {
                mutated ??= node;
            }
        }
        if (
            ts.isDeleteExpression(node) &&
            (ts.isElementAccessExpression(node.expression) || ts.isPropertyAccessExpression(node.expression)) &&
            isNamed(node.expression.expression, name)
        ) {
            mutated ??= node;
        }
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            isNamed(node.expression.expression, name)
        ) {
            const method = node.expression.name.text;
            if (method === 'push' || method === 'unshift') {
                values.push(...node.arguments);
            } else if (!NON_MUTATING_METHODS.has(method)) {
                mutated ??= node;
            }
        }
        ts.forEachChild(node, visit);
    };
    ts.forEachChild(scope, visit);
    return { values, mutated };
}

function traceIdentifier(identifier: ts.Identifier, seen: Set<ts.Node>): Trace {
    if (identifier.text === 'undefined') {
        return CONSTANT;
    }
    if (identifier.text === 'dbVars') {
        return { kind: 'dbVars' };
    }
    const binding = resolveBinding(identifier);
    if (!binding) {
        return { kind: 'unknown', node: identifier };
    }
    if ('parameter' in binding) {
        if (isIndexParameter(binding.parameter)) {
            return CONSTANT;
        }
        return { kind: 'parameter', name: identifier.text, node: binding.parameter };
    }
    const { declaration, scope } = binding;
    if (ts.isCatchClause(declaration.parent)) {
        return { kind: 'unknown', node: declaration };
    }
    const sources: Trace[] = [];
    const statement = declaration.parent?.parent;
    if (statement && (ts.isForOfStatement(statement) || ts.isForInStatement(statement))) {
        // `for (const x of list)`: an element of the list.
        sources.push(traceNode(statement.expression, seen));
    } else if (declaration.initializer) {
        sources.push(traceNode(declaration.initializer, seen));
    }
    if (ts.isIdentifier(declaration.name)) {
        const later = laterValues(identifier.text, scope);
        if (later.mutated) {
            return { kind: 'unknown', node: later.mutated };
        }
        for (const value of later.values) {
            sources.push(traceNode(value, seen));
        }
    }
    return combine(sources);
}

function traceCall(call: ts.CallExpression, seen: Set<ts.Node>): Trace {
    const callee = call.expression;
    if (ts.isIdentifier(callee) && callee.text === 'String') {
        return combine(call.arguments.map((argument) => traceNode(argument, seen)));
    }
    if (!ts.isPropertyAccessExpression(callee)) {
        return { kind: 'call', node: call };
    }
    const method = callee.name.text;
    if (method === 'map' || method === 'flatMap') {
        const callback = call.arguments[0];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) {
            // The new array holds what the callback returns, not the receiver's elements.
            return combine(ownReturns(callback).map((returned) => traceNode(returned, seen)));
        }
        return { kind: 'call', node: call };
    }
    if (RECEIVER_METHODS.has(method)) {
        const fromArguments = method === 'join' || method === 'concat' ? call.arguments : [];
        return combine([traceNode(callee.expression, seen), ...fromArguments.map((item) => traceNode(item, seen))]);
    }
    return { kind: 'call', node: call };
}

function traceNode(node: ts.Expression, seen: Set<ts.Node>): Trace {
    if (seen.has(node)) {
        return CONSTANT;
    }
    seen.add(node);
    if (
        ts.isStringLiteralLike(node) ||
        ts.isNumericLiteral(node) ||
        ts.isBigIntLiteral(node) ||
        node.kind === ts.SyntaxKind.TrueKeyword ||
        node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword
    ) {
        return CONSTANT;
    }
    if (
        ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isNonNullExpression(node) ||
        ts.isSatisfiesExpression(node) ||
        ts.isTypeAssertionExpression(node) ||
        ts.isAwaitExpression(node)
    ) {
        return traceNode(node.expression, seen);
    }
    if (ts.isTemplateExpression(node)) {
        return combine(node.templateSpans.map((span) => traceNode(span.expression, seen)));
    }
    if (ts.isIdentifier(node)) {
        return traceIdentifier(node, seen);
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        // A field of a constant is a constant, and a field of anything else
        // comes from it: `.length` is a number only on a real array or string,
        // and an argument can be `{ length: 'text' }`.
        return traceNode(node.expression, seen);
    }
    if (ts.isCallExpression(node)) {
        return traceCall(node, seen);
    }
    if (ts.isConditionalExpression(node)) {
        return combine([traceNode(node.whenTrue, seen), traceNode(node.whenFalse, seen)]);
    }
    if (ts.isBinaryExpression(node)) {
        const operator = node.operatorToken.kind;
        if (
            operator === ts.SyntaxKind.PlusToken ||
            operator === ts.SyntaxKind.BarBarToken ||
            operator === ts.SyntaxKind.QuestionQuestionToken ||
            operator === ts.SyntaxKind.AmpersandAmpersandToken ||
            operator === ts.SyntaxKind.CommaToken
        ) {
            return combine([traceNode(node.left, seen), traceNode(node.right, seen)]);
        }
        if (operator >= ts.SyntaxKind.FirstAssignment && operator <= ts.SyntaxKind.LastAssignment) {
            return traceNode(node.right, seen);
        }
        // Comparisons and arithmetic other than `+` give a boolean or a number.
        return CONSTANT;
    }
    if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node) || ts.isTypeOfExpression(node)) {
        return CONSTANT;
    }
    if (ts.isArrayLiteralExpression(node)) {
        return combine(
            node.elements.map((element) => traceNode(ts.isSpreadElement(element) ? element.expression : element, seen))
        );
    }
    return { kind: 'unknown', node };
}

/** Where a value comes from, following identifiers through the variables and parameters they read. */
export function traceValue(node: ts.Expression): Trace {
    return traceNode(node, new Set());
}
