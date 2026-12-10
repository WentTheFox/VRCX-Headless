/**
 * No client sends a mutating request to VRChat that nobody clicked for
 * (docs/specs/single-owner-sync/05-commit-gate.md). The server alone acts on
 * the user's behalf: its automatic replies and its old-print clean-up.
 *
 * The scan starts where a client runs upstream's code on its own: each case
 * of upstream's pipeline handler (`notification` excepted: a client receives
 * the handled notification and calls `handleNotification` only), the
 * functions that apply what the server observed, and those a notice calls. It
 * follows every call by name through `src/**`, and lists each VRChat request
 * it reaches with its HTTP method. A request that is not a `GET` fails the
 * scan. The scan does not go into the functions on {@link SERVER_ONLY}: a
 * client's copy of the code reaches them but sends nothing from them at run
 * time, for the reason given. A request reached by any other path still
 * fails.
 *
 * Following by name over-approximates: a call reaches every function of that
 * name, except that a call on one of the API's request objects
 * (`friendRequest.deleteFriend`) reaches only `src/api/`, and any other call
 * only the rest (`friendStore.deleteFriend` is the store's). That can only add
 * requests, never hide one. Names too common to mean anything (`get`, `then`)
 * are not followed.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { expectFound, findCaseLabels, findFunction, parseUpstream, UPSTREAM_SRC } from './scan.ts';

type FunctionLike = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;

/** Functions a client path reaches in the code whose non-GET requests only the server sends, by name. */
const SERVER_ONLY: Record<string, string> = {
    tryDeleteOldPrints:
        'deletes old prints; a client attached to a server leaves it after its refreshes (fork-hooks/old-print-cleanup-on-server)'
};

/** The functions a client calls for what the server observed and for its notices. */
const CLIENT_HANDLERS = [
    'applyUser',
    'applyCurrentUser',
    'applyPublicProfile',
    'applyGroup',
    'handleGroupList',
    'handleNotification',
    'handleNotificationV2',
    'handleGroupUserInstances',
    'refreshPrintTable'
];

/** The pipeline types a client does not handle with upstream's case. */
const NOT_CLIENT_CASES = new Set(['notification']);

/** Call names too common to follow: array, promise, map and logging methods, and their like. */
const NOT_FOLLOWED = new Set(
    (
        'then catch finally push pop shift unshift map filter forEach reduce find findIndex some every includes ' +
        'indexOf join slice splice sort concat keys values entries get set has delete add clear size toString ' +
        'log warn error info debug resolve reject all race parse stringify assign from isArray min max floor ' +
        'round ceil abs startsWith endsWith replace split trim toLowerCase toUpperCase test exec match now ' +
        'setTimeout clearTimeout setInterval clearInterval emit dismiss success warning t'
    ).split(' ')
);

function sourceFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== '__tests__' && entry.name !== 'localization' && entry.name !== 'types') {
                files.push(...sourceFiles(full));
            }
        } else if (/\.(js|ts)$/.test(entry.name) && !/\.(test|spec)\.|\.d\.ts$/.test(entry.name)) {
            files.push(full);
        }
    }
    return files;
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

type Indexed = { name: string; fn: FunctionLike; file: string };

/** Every named function in `src/**`, by name. */
function indexFunctions(): Map<string, Indexed[]> {
    const index = new Map<string, Indexed[]>();
    const add = (name: string, fn: FunctionLike, file: string) => {
        const list = index.get(name) ?? [];
        list.push({ name, fn, file });
        index.set(name, list);
    };
    for (const file of sourceFiles(UPSTREAM_SRC)) {
        const relative = path.relative(UPSTREAM_SRC, file).replaceAll('\\', '/');
        const source = parseUpstream(relative);
        const visit = (node: ts.Node) => {
            if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && node.body) {
                if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
                    add(node.name.text, node, relative);
                }
            } else if (
                (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
                (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
                isFunctionLike(node.initializer)
            ) {
                add(node.name.text, node.initializer, relative);
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return index;
}

/** Whether a call is made on one of the API's request objects (`src/api/index.ts`), such as `friendRequest.x(…)`. */
function isApiCall(call: ts.CallExpression): boolean {
    const expression = call.expression;
    return (
        ts.isPropertyAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text.endsWith('Request')
    );
}

/** The name a call is made by: `f(…)` or `x.f(…)`. */
function calleeName(call: ts.CallExpression): string | null {
    const expression = call.expression;
    if (ts.isIdentifier(expression)) {
        return expression.text;
    }
    if (ts.isPropertyAccessExpression(expression)) {
        return expression.name.text;
    }
    return null;
}

/** The HTTP method of a `request(endpoint, options)` call (`services/request.js`): `GET` unless it says otherwise. */
function requestMethod(call: ts.CallExpression): string {
    const options = call.arguments[1];
    if (!options || !ts.isObjectLiteralExpression(options)) {
        return 'GET';
    }
    for (const property of options.properties) {
        const name = property.name && ts.isIdentifier(property.name) ? property.name.text : null;
        if (name === 'method' && ts.isPropertyAssignment(property)) {
            return ts.isStringLiteralLike(property.initializer) ? property.initializer.text : 'UNKNOWN';
        }
        if (name !== null && /^(uploadImage|postData)/.test(name)) {
            return 'POST';
        }
    }
    return 'GET';
}

type Reached = { api: string; method: string; file: string; via: string[] };

/** The requests reached from `roots`, not going into any function named in `stopAt`. */
function scan(
    roots: { label: string; node: ts.Node }[],
    index: Map<string, Indexed[]>,
    stopAt: Set<string> = new Set()
): Reached[] {
    const reached = new Map<string, Reached>();
    stopped.clear();
    for (const root of roots) {
        const seen = new Set<ts.Node>();
        const queue: { node: ts.Node; owner: string; file: string; via: string[] }[] = [
            { node: root.node, owner: root.label, file: '', via: [root.label] }
        ];
        while (queue.length > 0) {
            const { node, owner, file, via } = queue.shift();
            if (seen.has(node)) continue;
            seen.add(node);
            const visit = (child: ts.Node) => {
                if (ts.isCallExpression(child)) {
                    const name = calleeName(child);
                    if (name === 'request' && ts.isIdentifier(child.expression)) {
                        const method = requestMethod(child);
                        const key = `${owner} ${method}`;
                        if (!reached.has(key)) {
                            reached.set(key, { api: owner, method, file, via });
                        }
                    } else if (name !== null && stopAt.has(name)) {
                        stopped.add(name);
                    } else if (name !== null && !NOT_FOLLOWED.has(name)) {
                        const api = isApiCall(child);
                        for (const target of index.get(name) ?? []) {
                            if (target.file.startsWith('api/') === api && !seen.has(target.fn)) {
                                queue.push({ node: target.fn, owner: name, file: target.file, via: [...via, name] });
                            }
                        }
                    }
                }
                ts.forEachChild(child, visit);
            };
            ts.forEachChild(node, visit);
        }
    }
    return [...reached.values()];
}

/** The names in `stopAt` the last {@link scan} met. */
const stopped = new Set<string>();

function clientRoots(index: Map<string, Indexed[]>): { label: string; node: ts.Node }[] {
    const websocket = parseUpstream('services/websocket.js');
    const handlePipeline = findFunction(websocket, 'handlePipeline');
    if (!handlePipeline) {
        throw new Error('no handlePipeline in services/websocket.js');
    }
    const roots: { label: string; node: ts.Node }[] = [];
    expectFound(findCaseLabels(handlePipeline), 'pipeline cases');
    const visit = (node: ts.Node) => {
        if (ts.isCaseClause(node) && ts.isStringLiteralLike(node.expression)) {
            if (!NOT_CLIENT_CASES.has(node.expression.text)) {
                roots.push({ label: `pipeline ${node.expression.text}`, node });
            }
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(handlePipeline);
    for (const name of CLIENT_HANDLERS) {
        const found = expectFound(index.get(name) ?? [], `a function named ${name}`);
        for (const entry of found) {
            roots.push({ label: name, node: entry.fn });
        }
    }
    return roots;
}

describe('automatic requests a client sends', () => {
    const index = indexFunctions();
    const serverOnly = new Set(Object.keys(SERVER_ONLY));
    const reached = scan(clientRoots(index), index, serverOnly);
    const reachedServerOnly = new Set(stopped);

    it('finds the request calls a client reaches', () => {
        expect(expectFound(reached, 'request calls reached from a client path').length).toBeGreaterThan(5);
        expect(reached.some((entry) => entry.method === 'GET')).toBe(true);
    });

    it("sees the automatic replies on the server's path, which clients no longer take", () => {
        const replies = scan(
            expectFound(index.get('handlePipelineNotification') ?? [], 'handlePipelineNotification').map((entry) => ({
                label: 'handlePipelineNotification',
                node: entry.fn
            })),
            index
        );
        const sent = replies.filter((entry) => entry.method !== 'GET').map((entry) => `${entry.method} ${entry.api}`);
        expect(sent).toEqual(expect.arrayContaining(['POST sendInvite', 'PUT hideNotification']));
    });

    it('reaches no request but a GET, other than those only the server makes', () => {
        const unexpected = reached
            .filter((entry) => entry.method !== 'GET')
            .map((entry) => `${entry.method} ${entry.api} (${entry.file}), via ${entry.via.join(' > ')}`);
        expect(unexpected).toEqual([]);
    });

    it('still reaches each function it lists as the server’s, and each still sends something other than a GET', () => {
        expect(Object.keys(SERVER_ONLY).filter((name) => !reachedServerOnly.has(name))).toEqual([]);
        for (const name of Object.keys(SERVER_ONLY)) {
            const roots = expectFound(index.get(name) ?? [], `a function named ${name}`).map((entry) => ({
                label: name,
                node: entry.fn
            }));
            const sent = scan(roots, index).filter((entry) => entry.method !== 'GET');
            expect(sent.map((entry) => entry.api)).not.toEqual([]);
        }
    });
});
