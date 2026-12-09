// Fails when a built web client bundle calls an `AppApi` method the web
// client's `AppApi` (client-web/shims/app-api.ts) does not answer and that is
// not listed below as refused on purpose.
//
// The web client has no native host: the shim answers a few methods and
// throws for the rest, which a click handler is expected to catch. A method
// upstream starts calling at page setup, unhandled, leaves the page blank
// with every test green. This lists every method the bundle calls, so a new
// one is a decision at the sync: answer it in the shim, or add it here.
//
// Calls are read from the parsed bundle; the global's name survives
// minification. It fails, too, when it finds no `AppApi` call at all, or a
// listed method the bundle no longer calls.
//
// Usage: node scripts/check-web-app-api.mts <bundle dir>
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'acorn';
import ts from 'typescript';

const SHIM = path.resolve(import.meta.dirname, '../client-web/shims/app-api.ts');

/**
 * Methods the web client does not answer: the shim throws and shows a toast.
 * They need the desktop host (files, the registry, windows, VR, the game,
 * updates). Answering one in the shim moves it out of this list.
 */
export const REFUSED_IN_WEB: readonly string[] = [
    'AddScreenshotMetadata',
    'CancelUpdate',
    'CheckForUpdateExe',
    'CheckUpdateProgress',
    'CopyImageToClipboard',
    'CropAllPrints',
    'CropPrintImage',
    'DeleteAllScreenshotMetadata',
    'DeleteScreenshotMetadata',
    'DeleteVRChatRegistryFolder',
    'DownloadUpdate',
    'FileLength',
    'FindScreenshotsBySearch',
    'FocusWindow',
    'GetAudioBase64',
    'GetColourBulk',
    'GetColourFromUserID',
    'GetImage',
    'GetScreenshotBase64',
    'GetVRChatLaunchArguments',
    'GetVRChatPhotosLocation',
    'GetVRChatRegistryJson',
    'MD5File',
    'OpenCalendarFile',
    'OpenDiscordProfile',
    'OpenFileSelectorDialog',
    'OpenFolderAndSelectItem',
    'OpenShortcutFolder',
    'OpenSteamStorePage',
    'OpenUGCPhotosFolder',
    'OVRTNotification',
    'QuitGame',
    'ReadConfigFile',
    'ReadConfigFileSafe',
    'ReadVrcRegJsonFile',
    'ResizeImageToFitLimits',
    'RestartApplication',
    'SaveEmojiToFile',
    'SavePrintToFile',
    'SaveStickerToFile',
    'SetStartup',
    'SetVR',
    'SetVRChatRegistry',
    'SetVRChatUserModeration',
    'SetZoom',
    'ShowDevTools',
    'SignFile',
    'TryOpenInstanceInVrc',
    'VrcClosedGracefully',
    'WriteConfigFile',
    'XSNotification'
];

type Node = { type: string; [key: string]: any };

const GLOBAL_HOLDERS = new Set(['window', 'globalThis', 'self']);

function isAppApi(node: Node | null | undefined): boolean {
    if (!node) {
        return false;
    }
    if (node.type === 'Identifier') {
        return node.name === 'AppApi';
    }
    return (
        node.type === 'MemberExpression' &&
        !node.computed &&
        node.property.name === 'AppApi' &&
        node.object.type === 'Identifier' &&
        GLOBAL_HOLDERS.has(node.object.name)
    );
}

const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

/**
 * `AppApi.<name>` member reads in one module: through `window.` and the like, string keys, and an alias (`const api =
 * AppApi`) within the function that declares it, until a parameter or local of the same name hides it. A computed key
 * (`AppApi[method]`) names no method and is skipped.
 */
export function appApiMembers(code: string): string[] {
    let program: Node;
    try {
        program = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }) as unknown as Node;
    } catch {
        program = parse(code, { ecmaVersion: 'latest', sourceType: 'script' }) as unknown as Node;
    }
    const names: string[] = [];
    const walk = (node: Node, aliases: Set<string>) => {
        let scoped = aliases;
        if (FUNCTION_TYPES.has(node.type) || node.type === 'Program') {
            scoped = functionAliases(node, scoped);
        }
        if (BLOCK_TYPES.has(node.type)) {
            scoped = blockAliases(node, scoped);
        }
        if (node.type === 'MemberExpression') {
            const holder = node.object;
            const isHolder = isAppApi(holder) || (holder.type === 'Identifier' && scoped.has(holder.name));
            if (isHolder && !node.computed && node.property.type === 'Identifier') {
                names.push(node.property.name);
            } else if (isHolder && node.computed && node.property.type === 'Literal') {
                names.push(String(node.property.value));
            }
        }
        for (const key of Object.keys(node)) {
            const value = node[key];
            if (Array.isArray(value)) {
                for (const item of value) {
                    if (item && typeof item.type === 'string') {
                        walk(item, scoped);
                    }
                }
            } else if (value && typeof value.type === 'string' && key !== 'loc') {
                walk(value, scoped);
            }
        }
    };
    walk(program, new Set());
    return names;
}

/** The names a binding pattern (`a`, `{ a, b: [c] }`, `d = 1`, `...e`) declares. */
function boundNames(pattern: Node | null | undefined, into: Set<string>) {
    if (!pattern) {
        return;
    }
    switch (pattern.type) {
        case 'Identifier':
            into.add(pattern.name);
            break;
        case 'ObjectPattern':
            pattern.properties.forEach((property: Node) =>
                boundNames(property.type === 'RestElement' ? property.argument : property.value, into)
            );
            break;
        case 'ArrayPattern':
            pattern.elements.forEach((element: Node | null) => boundNames(element, into));
            break;
        case 'AssignmentPattern':
            boundNames(pattern.left, into);
            break;
        case 'RestElement':
            boundNames(pattern.argument, into);
            break;
    }
}

/** Outer aliases less the names hidden here, plus the aliases declared here. */
function applyScope(outer: Set<string>, hidden: Set<string>, own: Set<string>): Set<string> {
    const visible = new Set([...outer].filter((name) => !hidden.has(name)));
    own.forEach((name) => visible.add(name));
    return visible;
}

/** One declarator: an `x = AppApi` alias, or names it hides. */
function declare(declarator: Node, hidden: Set<string>, own: Set<string>) {
    if (declarator.id.type === 'Identifier' && isAppApi(declarator.init)) {
        own.add(declarator.id.name);
    } else {
        boundNames(declarator.id, hidden);
    }
}

/**
 * Function scope: parameters, a function expression's own name, and the
 * `var` and function declarations anywhere in its body outside nested
 * functions. `let`, `const`, classes and catch parameters belong to their
 * block (`blockAliases`).
 */
function functionAliases(scope: Node, outer: Set<string>): Set<string> {
    const hidden = new Set<string>();
    const own = new Set<string>();
    (scope.params ?? []).forEach((param: Node) => boundNames(param, hidden));
    if (scope.type === 'FunctionExpression' && scope.id) {
        hidden.add(scope.id.name);
    }
    const visit = (node: Node) => {
        if (node !== scope && FUNCTION_TYPES.has(node.type)) {
            if (node.type === 'FunctionDeclaration' && node.id) {
                hidden.add(node.id.name);
            }
            return;
        }
        if (node.type === 'VariableDeclaration' && node.kind === 'var') {
            node.declarations.forEach((declarator: Node) => declare(declarator, hidden, own));
        }
        for (const value of Object.values(node)) {
            if (Array.isArray(value)) {
                value.forEach((item) => item && typeof item.type === 'string' && visit(item));
            } else if (value && typeof value.type === 'string') {
                visit(value);
            }
        }
    };
    visit(scope);
    return applyScope(outer, hidden, own);
}

const BLOCK_TYPES = new Set([
    'Program',
    'BlockStatement',
    'StaticBlock',
    'SwitchStatement',
    'CatchClause',
    'ForStatement',
    'ForInStatement',
    'ForOfStatement'
]);

/** Block scope: the `let`, `const` and class declarations directly in a block, a loop head or a catch parameter. */
function blockAliases(block: Node, outer: Set<string>): Set<string> {
    const hidden = new Set<string>();
    const own = new Set<string>();
    const declareStatement = (statement: Node | null | undefined) => {
        if (statement?.type === 'VariableDeclaration' && statement.kind !== 'var') {
            statement.declarations.forEach((declarator: Node) => declare(declarator, hidden, own));
        } else if (statement?.type === 'ClassDeclaration' && statement.id) {
            hidden.add(statement.id.name);
        }
    };
    switch (block.type) {
        case 'CatchClause':
            boundNames(block.param, hidden);
            break;
        case 'ForStatement':
            declareStatement(block.init);
            break;
        case 'ForInStatement':
        case 'ForOfStatement':
            declareStatement(block.left);
            break;
        case 'SwitchStatement':
            block.cases.forEach((clause: Node) => clause.consequent.forEach(declareStatement));
            break;
        default:
            block.body.forEach((statement: Node) =>
                declareStatement(statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement)
            );
    }
    return applyScope(outer, hidden, own);
}

/** The method names the shim's `IMPLEMENTED` object defines. */
export function shimMethods(shimSource = readFileSync(SHIM, 'utf8')): Set<string> {
    const source = ts.createSourceFile(SHIM, shimSource, ts.ScriptTarget.Latest, true);
    const methods = new Set<string>();
    const visit = (node: ts.Node) => {
        if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === 'IMPLEMENTED' &&
            node.initializer &&
            ts.isObjectLiteralExpression(node.initializer)
        ) {
            for (const member of node.initializer.properties) {
                if (member.name && (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))) {
                    methods.add(member.name.text);
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return methods;
}

/**
 * @param calls Method name to the files that call it
 * @returns One line per problem; empty when the bundle passes
 */
export function checkAppApiCalls(
    calls: Map<string, string[]>,
    provided: Set<string>,
    refused: readonly string[]
): string[] {
    if (calls.size === 0) {
        return ['found no AppApi calls: the scan no longer sees the bundle'];
    }
    if (provided.size === 0) {
        return ['found no methods in the web AppApi shim'];
    }
    const problems: string[] = [];
    const refusedSet = new Set(refused);
    for (const [method, files] of [...calls].sort(([a], [b]) => a.localeCompare(b))) {
        if (!provided.has(method) && !refusedSet.has(method)) {
            problems.push(
                `AppApi.${method} (${files.join(', ')}) is neither answered by client-web/shims/app-api.ts nor listed as refused`
            );
        }
    }
    for (const method of refused) {
        if (provided.has(method)) {
            problems.push(`AppApi.${method} is listed as refused but the shim answers it`);
        } else if (!calls.has(method)) {
            problems.push(`AppApi.${method} is listed as refused but the bundle no longer calls it`);
        }
    }
    return problems;
}

function jsFiles(dir: string): string[] {
    return readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.js'))
        .map((name) => path.join(dir, name));
}

/** Method name to the bundle files that call it. */
export function bundleCalls(dir: string): Map<string, string[]> {
    const calls = new Map<string, string[]>();
    for (const file of jsFiles(dir)) {
        for (const name of new Set(appApiMembers(readFileSync(file, 'utf8')))) {
            const relative = path.relative(dir, file).replaceAll('\\', '/');
            calls.set(name, [...(calls.get(name) ?? []), relative]);
        }
    }
    return calls;
}

if (import.meta.main) {
    const dir = process.argv[2];
    if (!dir) {
        console.error('Usage: node scripts/check-web-app-api.mts <bundle dir>');
        process.exit(2);
    }
    const calls = bundleCalls(dir);
    const problems = checkAppApiCalls(calls, shimMethods(), REFUSED_IN_WEB);
    for (const problem of problems) {
        console.error(problem);
    }
    console.log(`Checked ${calls.size} AppApi methods called in ${dir}`);
    // exitCode, not process.exit(), as in check-client-bundle.ts: a natural exit never hung in CI.
    process.exitCode = problems.length ? 1 : 0;
}
