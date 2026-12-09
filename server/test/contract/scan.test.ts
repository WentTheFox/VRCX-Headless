/**
 * The contract tests' scanner, on small sources whose answers are known.
 */
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    expectFound,
    findCalls,
    findCaseLabels,
    findFunction,
    findMemberCalls,
    parseSource,
    parseUpstream,
    returnedMembers,
    traceValue
} from './scan.ts';

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures/scan');

function fixture(name: string): ts.SourceFile {
    return parseSource(path.join(FIXTURES, name));
}

/** The value of `const sql` (or `var sql`) in a method of `trace.js`. */
function sqlOf(method: string): ts.Expression {
    const fn = findFunction(fixture('trace.js'), method);
    expect(fn, method).toBeDefined();
    let value: ts.Expression | undefined;
    const visit = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'sql') {
            value = node.name;
        }
        ts.forEachChild(node, visit);
    };
    visit(fn);
    expect(value, `sql in ${method}`).toBeDefined();
    return value;
}

describe('parsing', () => {
    it('throws on a missing file', () => {
        expect(() => parseSource(path.join(FIXTURES, 'missing.js'))).toThrow(/no such file/);
        expect(() => parseUpstream('services/no-such-module.js')).toThrow(/no such file/);
    });

    it('reads upstream as vrcx:apply leaves it', () => {
        expect(findFunction(parseUpstream('services/websocket.js'), 'handlePipeline')).toBeDefined();
    });
});

describe('expectFound', () => {
    it('returns a list that has something in it', () => {
        expect(expectFound([1], 'numbers')).toEqual([1]);
    });

    it('fails a scan that finds nothing', () => {
        const empty = fixture('empty.js');
        expect(() => expectFound(findCalls(empty, 'applyUser'), 'applyUser calls')).toThrow('found no applyUser calls');
        expect(() => expectFound(findCaseLabels(empty), 'case labels')).toThrow('found no case labels');
    });
});

describe('findFunction', () => {
    it('finds declarations, arrow constants and object methods', () => {
        const source = fixture('functions.js');
        expect(ts.isFunctionDeclaration(findFunction(source, 'handlePipeline'))).toBe(true);
        expect(ts.isArrowFunction(findFunction(source, 'applyLater'))).toBe(true);
        expect(ts.isMethodDeclaration(findFunction(source, 'refresh'))).toBe(true);
        expect(findFunction(source, 'missing')).toBeUndefined();
    });
});

describe('findCaseLabels', () => {
    it("reads a function's own case labels, not a nested function's", () => {
        const fn = findFunction(fixture('functions.js'), 'handlePipeline');
        expect(findCaseLabels(fn)).toEqual(['friend-online', 'friend-offline', 'friend-delete']);
    });
});

describe('findCalls', () => {
    it('matches a bare name as a call or a method, and a dotted name as written', () => {
        const source = fixture('functions.js');
        expect(findCalls(source, 'applyUser').map((call) => call.expression.getText())).toEqual([
            'applyUser',
            'applyUser',
            'this.applyUser'
        ]);
        expect(findCalls(source, 'database.addGamelog')).toHaveLength(1);
        expect(findCalls(source, 'this.addGamelog')).toHaveLength(0);
    });

    it('takes a predicate', () => {
        const calls = findCalls(fixture('functions.js'), (call) => call.arguments.some(ts.isObjectLiteralExpression));
        expect(calls.map((call) => call.expression.getText())).toEqual(['database.addGamelog', 'this.applyUser']);
    });
});

describe('findMemberCalls', () => {
    it('follows window., globalThis., string keys and an alias in its own scope', () => {
        const calls = findMemberCalls(fixture('members.js'), 'AppApi');
        expect(calls.map((item) => item.method)).toEqual(['OpenLink', 'FocusWindow', 'GetZoom', 'ShowDevTools']);
    });

    it('sees other globals by name', () => {
        expect(findMemberCalls(fixture('members.js'), 'LogWatcher').map((item) => item.method)).toEqual([
            'GetLogLines'
        ]);
    });
});

describe('returnedMembers', () => {
    it('reads the object a function returns', () => {
        const fn = findFunction(fixture('functions.js'), 'handlePipeline');
        expect([...returnedMembers(fn).keys()]).toEqual([]);
        const inList = findFunction(fixture('trace.js'), 'inList');
        expect([...returnedMembers(inList).keys()]).toEqual(['sql', 'args']);
    });
});

describe('traceValue', () => {
    it('traces a literal to a constant', () => {
        expect(traceValue(sqlOf('literal')).kind).toBe('constant');
    });

    it('traces the table prefix to dbVars', () => {
        expect(traceValue(sqlOf('prefix')).kind).toBe('dbVars');
    });

    it('traces a parameter passed through two locals to the parameter', () => {
        const trace = traceValue(sqlOf('throughTwoLocals'));
        expect(trace).toMatchObject({ kind: 'parameter', name: 'search' });
    });

    it("traces a bound IN list's text to a constant: only the parameters' names reach it", () => {
        expect(traceValue(sqlOf('inList')).kind).toBe('constant');
    });

    it("traces chunked values with a counter in each parameter's name to a constant", () => {
        expect(traceValue(sqlOf('chunks')).kind).toBe('constant');
    });

    it("traces a parameter's name built from an argument to that argument", () => {
        expect(traceValue(sqlOf('nameFromArgument'))).toMatchObject({ kind: 'parameter', name: 'prefix' });
    });

    it("traces a field of an argument's element to the argument", () => {
        expect(traceValue(sqlOf('elementOfArgument'))).toMatchObject({ kind: 'parameter', name: 'rows' });
    });

    it("traces a Map's forEach key to the Map, not to a constant index", () => {
        expect(traceValue(sqlOf('forEachKey'))).toMatchObject({ kind: 'parameter', name: 'key' });
    });

    it('resolves a name to the block that declares it, not the first declaration in the function', () => {
        expect(traceValue(sqlOf('shadowed'))).toMatchObject({ kind: 'parameter', name: 'search' });
    });

    it('answers unknown, not constant, for an element write or a mutating method', () => {
        expect(traceValue(sqlOf('elementWrite')).kind).toBe('unknown');
        expect(traceValue(sqlOf('spliced')).kind).toBe('unknown');
    });

    it("traces an argument's .length to the argument, and a literal array's to a constant", () => {
        expect(traceValue(sqlOf('lengthOfArgument'))).toMatchObject({ kind: 'parameter', name: 'input' });
        expect(traceValue(sqlOf('lengthOfLiteral')).kind).toBe('constant');
    });

    it('stops at a call and at an import', () => {
        expect(traceValue(sqlOf('fromCall')).kind).toBe('call');
        expect(traceValue(sqlOf('fromImport')).kind).toBe('unknown');
    });
});
