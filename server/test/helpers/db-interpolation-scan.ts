/**
 * Finds every `${…}` in upstream's database facade that can reach SQL text,
 * so that a value a caller passes never ends up there unbound. SQLite binds
 * values but not identifiers, so the only argument allowed into SQL text is
 * the table prefix (`dbVars.*`); everything else is a literal, or needs a
 * reviewed entry saying why it is safe.
 *
 * It sees template literals only. SQL built by `+` concatenation, or by a
 * helper outside the facade's files, is not scanned; upstream's facade builds
 * its SQL with templates, so review a change to either by hand.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

/**
 * Why a reviewed `${…}` cannot carry a caller's value into SQL:
 * - `constant`: a fragment built only from literals and parameter names, or from no argument at all
 * - `parameter-name`: builds the name of a `@parameter`, or a list of them
 * - `escaped`: upstream quotes the value and doubles every `'`, and the method throws on, or skips, a non-string
 */
export type InterpolationClass = 'constant' | 'parameter-name' | 'escaped';

export type ReviewedInterpolation = {
    class: InterpolationClass;
    /** For `escaped`: the argument, and where the method throws on or skips a non-string. */
    note?: string;
};

export type InterpolationSpan = {
    file: string;
    line: number;
    method: string;
    expression: string;
    key: string;
};

export type ScanResult = {
    /** Every span that can reach SQL text, whatever its class. */
    spans: InterpolationSpan[];
    /** Methods and top-level functions found, per file. */
    methodsPerFile: Record<string, number>;
    failures: string[];
};

/** Below this many spans in total, the scan has probably stopped seeing the facade. */
export const MIN_SPANS = 100;

function isFunctionLike(node: ts.Node | undefined): boolean {
    return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

function nameOf(name: ts.PropertyName | ts.BindingName | undefined): string {
    return name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) ? name.text : '<anonymous>';
}

/** The facade's methods: members of top-level object literals, and top-level functions. */
function collectMethods(source: ts.SourceFile): Map<ts.Node, string> {
    const methods = new Map<ts.Node, string>();
    for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement)) {
            methods.set(statement, nameOf(statement.name));
        }
        if (!ts.isVariableStatement(statement)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            const init = declaration.initializer;
            if (isFunctionLike(init)) {
                methods.set(init, nameOf(declaration.name));
            } else if (init && ts.isObjectLiteralExpression(init)) {
                for (const member of init.properties) {
                    if (ts.isMethodDeclaration(member)) {
                        methods.set(member, nameOf(member.name));
                    } else if (ts.isPropertyAssignment(member) && isFunctionLike(member.initializer)) {
                        methods.set(member.initializer, nameOf(member.name));
                    }
                }
            }
        }
    }
    return methods;
}

/** `{ '@name': value }` or `args['@name'] = value`: the node is bound, never SQL text. */
function isBoundValue(node: ts.Node): boolean {
    const parent = node.parent;
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
        return nameOf(parent.name).startsWith('@');
    }
    return (
        ts.isBinaryExpression(parent) &&
        parent.right === node &&
        parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isElementAccessExpression(parent.left) &&
        ts.isStringLiteralLike(parent.left.argumentExpression) &&
        parent.left.argumentExpression.text.startsWith('@')
    );
}

/** An identifier that names a property rather than reading a variable. */
function isPropertyName(node: ts.Identifier): boolean {
    const parent = node.parent;
    return (
        ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) &&
            parent.name === node) ||
        (ts.isBindingElement(parent) && parent.propertyName === node)
    );
}

/**
 * `const searchLike = `%${search}%`` whose every read is a bound value. The
 * template's own spans are then never SQL text, but an unbound `${search}`
 * elsewhere in the method is still a span of its own and still fails. Reads
 * are matched by name across the declaring block, so a shadowing name counts
 * against it, which errs towards failing.
 */
function isBoundConst(node: ts.TemplateExpression): boolean {
    const declaration = node.parent;
    if (
        !ts.isVariableDeclaration(declaration) ||
        declaration.initializer !== node ||
        !ts.isIdentifier(declaration.name) ||
        !ts.isVariableDeclarationList(declaration.parent) ||
        !(declaration.parent.flags & ts.NodeFlags.Const)
    ) {
        return false;
    }
    const name = declaration.name.text;
    let scope: ts.Node = declaration.parent;
    while (scope.parent && !ts.isBlock(scope) && !ts.isSourceFile(scope)) {
        scope = scope.parent;
    }
    let allBound = true;
    const visit = (current: ts.Node) => {
        if (
            ts.isIdentifier(current) &&
            current.text === name &&
            current !== declaration.name &&
            !isPropertyName(current) &&
            !isBoundValue(current)
        ) {
            allBound = false;
        }
        ts.forEachChild(current, visit);
    };
    visit(scope);
    return allBound;
}

/** A template whose text cannot reach SQL: a bound value, a lookup key, a log line. */
function cannotReachSql(node: ts.TemplateExpression): boolean {
    if (isBoundValue(node) || isBoundConst(node)) {
        return true;
    }
    const parent = node.parent;
    if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
        // Under any other key the template may be SQL text (`{ sql: `…` }`).
        return false;
    }
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) {
        return true;
    }
    if (ts.isCallExpression(parent) && parent.arguments.includes(node)) {
        const callee = parent.expression;
        return (
            ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === 'console'
        );
    }
    return false;
}

function isAllowedWithoutReview(expression: ts.Expression): boolean {
    if (ts.isStringLiteral(expression) || ts.isNumericLiteral(expression)) {
        return true;
    }
    if (ts.isNoSubstitutionTemplateLiteral(expression)) {
        return true;
    }
    if (ts.isParenthesizedExpression(expression)) {
        return isAllowedWithoutReview(expression.expression);
    }
    // `cond ? 'AND x = @x' : ''`: either branch is a literal.
    if (ts.isConditionalExpression(expression)) {
        return isAllowedWithoutReview(expression.whenTrue) && isAllowedWithoutReview(expression.whenFalse);
    }
    // The table prefix and the size settings: only the prefix rule and the
    // clamps on the RPC side set them.
    let root: ts.Expression = expression;
    while (ts.isPropertyAccessExpression(root)) {
        root = root.expression;
    }
    return root !== expression && ts.isIdentifier(root) && root.text === 'dbVars';
}

/**
 * @param files Absolute paths of facade-shaped modules
 * @param reviewed Reviewed spans, keyed `file:method:expression` (`file` is the base name)
 */
export function scanDatabaseInterpolations(
    files: string[],
    reviewed: Record<string, ReviewedInterpolation>
): ScanResult {
    const spans: InterpolationSpan[] = [];
    const methodsPerFile: Record<string, number> = {};
    const failures: string[] = [];
    const used = new Set<string>();

    for (const filePath of files) {
        const file = path.basename(filePath);
        const source = ts.createSourceFile(
            filePath,
            readFileSync(filePath, 'utf8'),
            ts.ScriptTarget.Latest,
            true,
            ts.ScriptKind.JS
        );
        const methods = collectMethods(source);
        methodsPerFile[file] = methods.size;

        const methodOf = (node: ts.Node): string => {
            for (let current = node; current; current = current.parent) {
                if (methods.has(current)) {
                    return methods.get(current);
                }
            }
            return '<module>';
        };

        const visit = (node: ts.Node) => {
            if (ts.isTemplateExpression(node) && !cannotReachSql(node)) {
                for (const span of node.templateSpans) {
                    const expression = span.expression;
                    const line = source.getLineAndCharacterOfPosition(expression.getStart(source)).line + 1;
                    const method = methodOf(node);
                    const text = expression.getText(source);
                    const key = `${file}:${method}:${text}`;
                    spans.push({ file, line, method, expression: text, key });
                    if (isAllowedWithoutReview(expression)) {
                        continue;
                    }
                    if (Object.hasOwn(reviewed, key)) {
                        used.add(key);
                        continue;
                    }
                    failures.push(`${file}:${line} ${method}: \${${text}} can reach SQL text and is not reviewed`);
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);

        if (methods.size < 1) {
            failures.push(`${file}: no methods found; the scan no longer understands this file`);
        }
    }

    for (const key of Object.keys(reviewed)) {
        if (!used.has(key)) {
            failures.push(`reviewed entry ${key} matched nothing; remove it or update its key`);
        }
    }
    return { spans, methodsPerFile, failures };
}
