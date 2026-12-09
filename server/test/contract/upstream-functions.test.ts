/**
 * Each upstream function the fork calls, as its facade in
 * `server/src/upstream/` names it, still exists and is a function. The facade
 * check (`pnpm run typecheck:upstream`) checks the signatures; this checks
 * that every facade is in that check, and that the export is there at run
 * time. It does not compare parameter counts, which miss a change in meaning
 * and change when upstream adds a default.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    expectFound,
    findFunction,
    findStoreSetup,
    type FunctionLike,
    importOf,
    parseSource,
    parseUpstream,
    resolveImport,
    returnedMembers,
    UPSTREAM_SRC
} from './scan.ts';

const FACADE_DIR = path.resolve(import.meta.dirname, '../../src/upstream');
const CHECK_FILE = path.resolve(import.meta.dirname, 'upstream-facades.check.ts');

type Facade = {
    file: string;
    type: string;
    module: string;
    /** `name`, `default.name` or `useXStore().name` */
    exportPath: string;
    member: string;
    existenceOnly: boolean;
    isRef: boolean;
};

function readFacades(): Facade[] {
    const facades: Facade[] = [];
    const files = expectFound(
        readdirSync(FACADE_DIR).filter((name) => name.endsWith('.d.ts')),
        'facade files'
    );
    for (const file of files) {
        const source = parseSource(path.join(FACADE_DIR, file));
        for (const statement of source.statements) {
            if (!ts.isTypeAliasDeclaration(statement)) {
                continue;
            }
            const tags = ts.getJSDocTags(statement);
            const upstream = tags.find((tag) => tag.tagName.text === 'upstream');
            const comment = typeof upstream?.comment === 'string' ? upstream.comment.trim() : '';
            const [module, exportPath] = comment.split(/\s+/);
            if (!module || !exportPath) {
                throw new Error(`${file}: ${statement.name.text} has no "@upstream <module> <export>" tag`);
            }
            const contract = tags.find((tag) => tag.tagName.text === 'contract');
            facades.push({
                file,
                type: statement.name.text,
                module,
                exportPath,
                member: exportPath.split('.').at(-1),
                existenceOnly: typeof contract?.comment === 'string' && contract.comment.trim() === 'existence-only',
                isRef: statement.type.getText(source).startsWith('Ref<')
            });
        }
    }
    return expectFound(facades, 'facades');
}

/** `checks` in the facade check file: key to the type it `satisfies`. */
function readChecks(): Map<string, string> {
    const source = parseSource(CHECK_FILE);
    const checks = new Map<string, string>();
    const visit = (node: ts.Node) => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === 'checks' &&
            node.initializer &&
            ts.isObjectLiteralExpression(node.initializer)
        ) {
            for (const property of node.initializer.properties) {
                if (
                    ts.isPropertyAssignment(property) &&
                    ts.isIdentifier(property.name) &&
                    ts.isSatisfiesExpression(property.initializer)
                ) {
                    checks.set(property.name.text, property.initializer.type.getText(source));
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    expectFound([...checks.keys()], 'entries in the facade check');
    return checks;
}

type MemberKind = 'function' | 'ref' | 'unknown';

/** What a store or composable returns under `name`, following one destructured call into its module. */
function memberKind(source: ts.SourceFile, fn: FunctionLike, name: string, depth = 0): MemberKind {
    const value = returnedMembers(fn).get(name);
    if (!value) {
        return 'unknown';
    }
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isMethodDeclaration(value)) {
        return 'function';
    }
    if (!ts.isIdentifier(value) || !fn.body || !ts.isBlock(fn.body)) {
        return 'unknown';
    }
    for (const statement of fn.body.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === value.text) {
            return 'function';
        }
        if (!ts.isVariableStatement(statement)) {
            continue;
        }
        for (const declaration of statement.declarationList.declarations) {
            const init = declaration.initializer;
            if (ts.isIdentifier(declaration.name) && declaration.name.text === value.text) {
                if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
                    return 'function';
                }
                if (
                    init &&
                    ts.isCallExpression(init) &&
                    ts.isIdentifier(init.expression) &&
                    ['ref', 'shallowRef'].includes(init.expression.text)
                ) {
                    return 'ref';
                }
                return 'unknown';
            }
            if (
                ts.isObjectBindingPattern(declaration.name) &&
                init &&
                ts.isCallExpression(init) &&
                ts.isIdentifier(init.expression) &&
                depth < 2
            ) {
                const element = declaration.name.elements.find(
                    (item) => ts.isIdentifier(item.name) && item.name.text === value.text
                );
                if (!element) {
                    continue;
                }
                const property = element.propertyName ? element.propertyName.getText(source) : value.text;
                const callee = init.expression.text;
                const local = findFunction(source, callee);
                if (local) {
                    return memberKind(source, local, property, depth + 1);
                }
                const imported = importOf(source, callee);
                const file = imported && resolveImport(source, imported.specifier);
                if (!file) {
                    return 'unknown';
                }
                const target = parseSource(file);
                const composable = findFunction(target, imported.exported);
                return composable ? memberKind(target, composable, property, depth + 1) : 'unknown';
            }
        }
    }
    return 'unknown';
}

describe('upstream facades', () => {
    const facades = readFacades();
    const checks = readChecks();

    it('are each in the facade check, against their own type unless existence-only', () => {
        const problems: string[] = [];
        for (const facade of facades) {
            const checked = checks.get(facade.member);
            if (!checked) {
                problems.push(`${facade.file}: ${facade.member} is not in upstream-facades.check.ts`);
            } else if (facade.existenceOnly ? checked !== 'ExistenceOnly' : !checked.endsWith(`.${facade.type}`)) {
                problems.push(`${facade.file}: ${facade.member} is checked against ${checked}`);
            }
        }
        const declared = new Set(facades.map((facade) => facade.member));
        for (const key of checks.keys()) {
            if (!declared.has(key)) {
                problems.push(`upstream-facades.check.ts: ${key} has no facade`);
            }
        }
        expect(problems).toEqual([]);
    });

    // A store member is named `useXStore().member`; anything else is a module export.
    const STORE_MEMBER = /^(\w+)\(\)\.(\w+)$/;
    const storeMembers = facades.filter((facade) => STORE_MEMBER.test(facade.exportPath));
    const moduleExports = facades.filter((facade) => !STORE_MEMBER.test(facade.exportPath));

    it.each(storeMembers.map((facade) => [`${facade.module} ${facade.exportPath}`, facade] as const))(
        '%s exists',
        (_label, facade) => {
            const [, storeName, member] = facade.exportPath.match(STORE_MEMBER);
            const source = parseUpstream(facade.module);
            const setup = findStoreSetup(source, storeName);
            expect(setup, `${storeName} in ${facade.module}`).toBeDefined();
            expect(memberKind(source, setup, member)).toBe(facade.isRef ? 'ref' : 'function');
        }
    );

    it.each(moduleExports.map((facade) => [`${facade.module} ${facade.exportPath}`, facade] as const))(
        '%s exists',
        async (_label, facade) => {
            const module = await import(pathToFileURL(path.join(UPSTREAM_SRC, facade.module)).href);
            const value = facade.exportPath.split('.').reduce((object, key) => object?.[key], module);
            expect(typeof value).toBe('function');
        }
    );
});
