/**
 * Every upstream `watch` whose source reads `watchState.isLoggedIn`,
 * `isFriendsLoaded` or `isFavoritesLoaded` has an entry in the resync's
 * table (`client-web/shims/resync-loaders.ts`), saying whether the resync
 * calls its loader, covers it with another step, or skips it. A resync
 * changes none of those flags the way a sign-in does, so a watcher upstream
 * adds is a loader the resync would silently not run: this fails on it, and
 * on an entry whose watcher has gone.
 *
 * A watcher is named by its file, the flags its source reads and the
 * functions its callback calls, so moving lines changes nothing, and a
 * changed callback asks for its decision again.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { LOGIN_LOADERS } from '../../../client-web/shims/resync-loaders.ts';
import { expectFound, UPSTREAM_SRC } from './scan.ts';

const FLAGS = new Set(['isLoggedIn', 'isFriendsLoaded', 'isFavoritesLoaded']);

type Watcher = { file: string; flags: string[]; calls: string[] };

function* sourceFiles(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name !== '__tests__') {
                yield* sourceFiles(full);
            }
        } else if (/\.(js|ts|vue)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
            yield full;
        }
    }
}

/** A file's script: the whole of a `.js` or `.ts` file, every `<script>` block of a `.vue` one. */
function parse(file: string): ts.SourceFile {
    let text = readFileSync(file, 'utf8');
    if (file.endsWith('.vue')) {
        text = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
    }
    const typed = file.endsWith('.ts') || /<script\b[^>]*lang=["']ts["']/.test(readFileSync(file, 'utf8'));
    return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, typed ? ts.ScriptKind.TS : ts.ScriptKind.JS);
}

function calledName(call: ts.CallExpression): string {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
        return callee.text;
    }
    if (ts.isPropertyAccessExpression(callee)) {
        return callee.name.text;
    }
    return callee.getText();
}

function findWatchers(): Watcher[] {
    const watchers: Watcher[] = [];
    for (const file of sourceFiles(UPSTREAM_SRC)) {
        const relative = path.relative(UPSTREAM_SRC, file).replaceAll('\\', '/');
        const visit = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === 'watch' &&
                node.arguments.length >= 2
            ) {
                const flags = new Set<string>();
                const readFlags = (inner: ts.Node) => {
                    if (ts.isPropertyAccessExpression(inner) && FLAGS.has(inner.name.text)) {
                        flags.add(inner.name.text);
                    }
                    ts.forEachChild(inner, readFlags);
                };
                readFlags(node.arguments[0]);
                if (flags.size > 0) {
                    const calls = new Set<string>();
                    const readCalls = (inner: ts.Node) => {
                        if (ts.isCallExpression(inner)) {
                            calls.add(calledName(inner));
                        }
                        ts.forEachChild(inner, readCalls);
                    };
                    readCalls(node.arguments[1]);
                    watchers.push({ file: relative, flags: [...flags].toSorted(), calls: [...calls].toSorted() });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(parse(file));
    }
    return watchers;
}

const key = (watcher: Watcher) => `${watcher.file} [${watcher.flags.join(', ')}] -> ${watcher.calls.join(', ')}`;

describe('login-time loaders', () => {
    const watchers = expectFound(findWatchers(), 'watcher on isLoggedIn, isFriendsLoaded or isFavoritesLoaded');
    const entries = LOGIN_LOADERS.map((entry) =>
        Object.assign({}, entry, { flags: entry.flags.toSorted(), calls: entry.calls.toSorted() })
    );

    it('has a decision for every watcher upstream has', () => {
        const known = new Set(entries.map(key));
        expect(watchers.map(key).filter((name) => !known.has(name))).toEqual([]);
    });

    it('has no entry whose watcher has gone', () => {
        const found = new Set(watchers.map(key));
        expect(entries.map(key).filter((name) => !found.has(name))).toEqual([]);
    });

    it('names each watcher once', () => {
        const names = entries.map(key);
        expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
    });

    it('gives every entry a reason', () => {
        expect(entries.filter((entry) => !entry.reason).map(key)).toEqual([]);
    });

    it('gives every call a loader and the forms that run it, and nothing else a loader', () => {
        const calls = entries.filter((entry) => entry.decision === 'call');
        expect(calls.filter((entry) => typeof entry.run !== 'function' || !entry.forms?.length).map(key)).toEqual([]);
        expect(entries.filter((entry) => entry.decision !== 'call' && entry.run).map(key)).toEqual([]);
    });

    it('never runs the player-list loader, which would rebuild a running game from the database', () => {
        const playerList = entries.find((entry) => entry.calls.includes('tryLoadPlayerList'));
        expect(playerList?.decision).toBe('skip');
    });
});
