/**
 * When a write of a device line fails, the server runs the line again from
 * the state before it (`server/src/ingest/line-memory.ts`). Upstream's
 * game-log flow keeps state in memory that it changes before awaiting a
 * write, and reads to skip a repeat: left as the failed attempt changed it,
 * the retry takes the line for one already stored and writes nothing.
 *
 * This test finds every piece of mutable state declared by that flow (the
 * game-log store's setup, its "Now Playing" handler and media parsers, and
 * the game-log coordinator's module scope) and fails on one not listed
 * below: each is either saved by the line memory, whose behaviour
 * `server/test/ingest/line-memory.test.ts` checks, or says why a retry does
 * not need it put back. A new piece of state then gets that decision before
 * a failed write can lose a row through it.
 */
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { expectFound, findFunction, findStoreSetup, type FunctionLike, parseSource, parseUpstream } from './scan.ts';

const SAVED = 'saved and put back by the line memory';
const VIEW = 'what the Game Log view shows; no handler reads it to decide what to write';

const STATE: Record<string, string> = {
    // stores/gameLog/index.js
    'gameLog.nowPlaying': SAVED,
    'gameLog.nowPlayingEntry': SAVED,
    'gameLog.lastVideoUrl': SAVED,
    'gameLog.lastResourceloadUrl': SAVED,
    'gameLog.state':
        'the avatar each player last wore: changed only by set, delete and clear, which a retry repeats to the same end, and avatar changes are not stored',
    'gameLog.nowPlayingTimer': 'the progress ticker, restarted by whatever marks a video playing',
    'gameLog.latestGameLogEntry': 'the newest row for the Game Log widget; display only',
    'gameLog.initPromise': 'the store loading its table; no line changes it',
    'gameLog.gameLogTableData': VIEW,
    'gameLog.gameLogTable': VIEW,
    'gameLog.sessionsViewMode': VIEW,
    'gameLog.sessionsSegments': VIEW,
    'gameLog.sessionsCursor': VIEW,
    'gameLog.sessionsLoading': VIEW,
    'gameLog.sessionsHasMore': VIEW,
    'gameLog.sessionsVipFilter': VIEW,
    'gameLog.sessionsEventFilters': VIEW,
    'gameLog.sessionsSearch': VIEW,
    'gameLog.sessionsDateFrom': VIEW,
    'gameLog.sessionsDateTo': VIEW,
    'gameLog.sessionsRawLocations': VIEW,
    'gameLog.sessionsRawEvents': VIEW,
    'gameLog.sessionsReloadPending': VIEW,
    'gameLog.rebuildSessionsTimer': VIEW,
    'gameLog.module.SESSIONS_EVENT_FILTER_TYPES': "the Game Log view's filter choices, a constant list",
    // stores/gameLog/nowPlayingSpec.js
    'nowPlayingSpec.producers': SAVED,
    'nowPlayingSpec.followedId': SAVED,
    'nowPlayingSpec.changeSequence': SAVED,
    'nowPlayingSpec.module.saveLatestHandlerMemory': "the fork's hook that saves this handler's state",
    // coordinators/gameLogCoordinator.js
    'coordinator.module.youtubeBotErrorPrompted': 'a prompt shown once; it decides no write',
    'coordinator.module.gameLogQueue': "upstream's own line queue; the server calls addGameLogEntry directly"
};

const STATE_FACTORIES = new Set(['ref', 'shallowRef', 'reactive']);
const COLLECTIONS = new Set(['Map', 'Set', 'WeakMap', 'WeakSet']);

/**
 * Whether a declaration holds mutable state: any `let`, or a `const` ref,
 * reactive object, collection, or array or object literal.
 */
function isState(declaration: ts.VariableDeclaration, isLet: boolean): boolean {
    const init = declaration.initializer;
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
        return isLet;
    }
    if (isLet) {
        return true;
    }
    if (!init) {
        return false;
    }
    if (ts.isCallExpression(init) && ts.isIdentifier(init.expression)) {
        return STATE_FACTORIES.has(init.expression.text);
    }
    if (ts.isArrayLiteralExpression(init) || ts.isObjectLiteralExpression(init)) {
        return true;
    }
    return ts.isNewExpression(init) && ts.isIdentifier(init.expression) && COLLECTIONS.has(init.expression.text);
}

/** The state declared directly in a list of statements, named `<prefix>.<name>`. */
function stateIn(statements: readonly ts.Statement[], prefix: string): string[] {
    const names: string[] = [];
    for (const statement of statements) {
        if (!ts.isVariableStatement(statement)) {
            continue;
        }
        const isLet = (statement.declarationList.flags & ts.NodeFlags.Let) !== 0;
        for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && isState(declaration, isLet)) {
                names.push(`${prefix}.${declaration.name.text}`);
            }
        }
    }
    return names;
}

function bodyOf(fn: FunctionLike | undefined, what: string): readonly ts.Statement[] {
    if (!fn?.body || !ts.isBlock(fn.body)) {
        throw new Error(`cannot find ${what}`);
    }
    return fn.body.statements;
}

function declaredState(): string[] {
    const store = parseUpstream('stores/gameLog/index.js');
    const spec = parseUpstream('stores/gameLog/nowPlayingSpec.js');
    const parsers = parseUpstream('stores/gameLog/mediaParsers.js');
    const coordinator = parseUpstream('coordinators/gameLogCoordinator.js');
    return [
        ...stateIn(bodyOf(findStoreSetup(store, 'useGameLogStore'), 'useGameLogStore'), 'gameLog'),
        ...stateIn(store.statements, 'gameLog.module'),
        ...stateIn(
            bodyOf(findFunction(spec, 'createNowPlayingSpecHandler'), 'the Now Playing handler'),
            'nowPlayingSpec'
        ),
        ...stateIn(spec.statements, 'nowPlayingSpec.module'),
        ...stateIn(bodyOf(findFunction(parsers, 'createMediaParsers'), 'the media parsers'), 'mediaParsers'),
        ...stateIn(parsers.statements, 'mediaParsers.module'),
        ...stateIn(coordinator.statements, 'coordinator.module')
    ];
}

describe("the game-log flow's memory", () => {
    // Passing proves every piece of state the flow declares is either saved by the line memory or recorded as one a
    // retry does not need put back, and that the list names nothing the flow no longer declares.
    it('is each saved for a retry, or says why a retry does not need it', () => {
        const declared = expectFound(declaredState(), 'state in the game-log flow');
        expect(
            declared.filter((name) => !(name in STATE)),
            'add each to STATE: saved by the line memory, or why a retry does not need it'
        ).toEqual([]);
        expect(Object.keys(STATE).filter((name) => !declared.includes(name))).toEqual([]);
    });

    // A name listed as saved must be read where the saving happens: the line memory for the store's public state,
    // the store's `saveNowPlayingMemory` for its private row, the handler's saved-memory hook for the players it
    // follows. Passing proves no state is listed as saved that the saving code does not touch.
    it('lists as saved only what the saving code reads', () => {
        const store = parseUpstream('stores/gameLog/index.js');
        const spec = parseUpstream('stores/gameLog/nowPlayingSpec.js');
        const lineMemory = parseSource(path.resolve(import.meta.dirname, '../../src/ingest/line-memory.ts'));
        const savers = [
            findFunction(lineMemory, 'createLineMemory'),
            findFunction(store, 'saveNowPlayingMemory'),
            hookAssigned(spec, 'saveLatestHandlerMemory')
        ];
        const read = new Set(savers.flatMap((saver, at) => namesIn(saver, `saver ${at}`)));
        const saved = Object.keys(STATE).filter((name) => STATE[name] === SAVED);
        expect(saved.filter((name) => !read.has(name.split('.').at(-1)))).toEqual([]);
    });
});

/** The function assigned to `name` (`name = () => …`) anywhere in a file. */
function hookAssigned(source: ts.SourceFile, name: string): ts.Node | undefined {
    let found: ts.Node | undefined;
    const visit = (node: ts.Node) => {
        if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(node.left) &&
            node.left.text === name
        ) {
            found = node.right;
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
}

/** Every identifier and property name used in a function. */
function namesIn(scope: ts.Node | undefined, what: string): string[] {
    if (!scope) {
        throw new Error(`cannot find ${what}`);
    }
    const names: string[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isIdentifier(node)) {
            names.push(node.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(scope);
    return names;
}
