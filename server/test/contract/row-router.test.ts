/**
 * The row router's contract. Server half: every database writer that
 * returns a row has a set to push it under, and every `type` upstream's feed
 * and game-log lookups produce maps to the table it came from
 * (`shared/protocol/row-sets.ts`). Without the second, a client could not
 * key a lookup row by table, and would show a pushed row twice or drop it.
 * Client half: every set has a route in the router (`shared/link/row-router.ts`),
 * and every lookup that fills a table is one the router hears of.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { LOOKUP_GROUPS, ROW_ROUTES, tableGroup } from '../../../shared/link/row-router.ts';
import { DB_MANIFEST } from '../../../shared/protocol/db-manifest.ts';
import { RowSet } from '../../../shared/protocol/messages.ts';
import {
    LOOKUP_TYPE_TABLES,
    lookupRowTable,
    ROW_SET_FIELDS,
    ROW_SET_TABLES,
    storedRow
} from '../../../shared/protocol/row-sets.ts';
import { expectFound, findFunction, lineOf, parseUpstream } from './scan.ts';

const LOOKUP_FILES = ['services/database/feed.js', 'services/database/gameLog.js'];

/** A table name after `FROM`, with or without the per-user `${dbVars.userPrefix}_` in front. */
const FROM_TABLE = String.raw`FROM\s+(?:\$\{[^}]+\}_)?(\w+)`;

/** `'GPS' AS type … FROM <table>`: a literal type and the table its subquery reads. */
const LITERAL_TYPE = new RegExp(String.raw`'(\w+)'\s+AS\s+type\b[\s\S]*?${FROM_TABLE}`, 'g');

/** A subquery selecting a stored type column (`type`, or `resource_type AS type`), and its table. */
const STORED_TYPE = new RegExp(
    String.raw`SELECT\s+id,\s*created_at,\s*(?:[\w\s,]*?,\s*)?(?:resource_type\s+AS\s+type|type)\s*,[^']*?${FROM_TABLE}`,
    'g'
);

/** A comparison with a stored type value: `type = 'Online'`, `resource_type != 'StringLoad'`. */
const STORED_TYPE_VALUE = /\b(?:resource_)?type\s*!?=\s*'(\w+)'/g;

type Found = { type: string; table?: string; where: string };

function scan() {
    const literal: Found[] = [];
    const storedTables: Found[] = [];
    const storedValues: Found[] = [];
    const objectTypes: Found[] = [];
    for (const file of LOOKUP_FILES) {
        const source = parseUpstream(file);
        const visit = (node: ts.Node) => {
            const where = `${file}:${lineOf(node)}`;
            if (ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node)) {
                const text = node.getText(source);
                for (const match of text.matchAll(LITERAL_TYPE)) {
                    literal.push({ type: match[1], table: match[2], where });
                }
                for (const match of text.matchAll(STORED_TYPE)) {
                    storedTables.push({ type: '', table: match[1], where });
                }
                for (const match of text.matchAll(STORED_TYPE_VALUE)) {
                    storedValues.push({ type: match[1], where });
                }
                return;
            }
            // The row objects the older lookups build by hand: `{ type: 'Location', … }`.
            if (
                ts.isPropertyAssignment(node) &&
                ts.isIdentifier(node.name) &&
                node.name.text === 'type' &&
                ts.isStringLiteral(node.initializer)
            ) {
                objectTypes.push({ type: node.initializer.text, where });
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return { literal, storedTables, storedValues, objectTypes };
}

const found = scan();

describe('rows the database writers return', () => {
    it('have a set for every manifest method that returns a row', () => {
        const returning = expectFound(
            Object.entries(DB_MANIFEST).filter(([, entry]) => entry.returnsRow === true),
            'manifest methods that return a row'
        );
        for (const [method, entry] of returning) {
            expect(entry.set, method).toBeDefined();
        }
    });

    it('name one table per set', () => {
        expect(Object.keys(ROW_SET_TABLES).toSorted()).toEqual([...RowSet.options].toSorted());
        expect(new Set(Object.values(ROW_SET_TABLES)).size).toBe(RowSet.options.length);
    });
});

describe('the fields a pushed row carries', () => {
    /** The `entry.<field>` reads of a single-row writer: the values it binds. */
    function boundFields(method: string): string[] {
        for (const file of LOOKUP_FILES) {
            const fn = findFunction(parseUpstream(file), method);
            if (fn === undefined) {
                continue;
            }
            const fields = new Set<string>();
            const visit = (node: ts.Node) => {
                if (
                    ts.isPropertyAccessExpression(node) &&
                    ts.isIdentifier(node.expression) &&
                    node.expression.text === 'entry'
                ) {
                    fields.add(node.name.text);
                }
                ts.forEachChild(node, visit);
            };
            visit(fn);
            return [...fields];
        }
        throw new Error(`cannot find ${method} in ${LOOKUP_FILES.join(' or ')}`);
    }

    it("are the fields each set's writer binds", () => {
        const writers = expectFound(
            Object.entries(DB_MANIFEST).filter(
                ([method, entry]) => entry.returnsRow === true && method.endsWith('ToDatabase')
            ),
            'single-row writers'
        );
        expect(new Set(writers.map(([, entry]) => entry.set))).toEqual(new Set(RowSet.options));
        for (const [method, entry] of writers) {
            expect(boundFields(method).toSorted(), method).toEqual([...ROW_SET_FIELDS[entry.set]].toSorted());
        }
    });

    it('keep the type only where a lookup of that table produces it', () => {
        const row = { created_at: 'c', data: 'd', rowId: 3, extra: 1 };
        expect(storedRow('gamelog.event', { ...row, type: 'Event' })).toEqual({
            created_at: 'c',
            data: 'd',
            rowId: 3,
            type: 'Event'
        });
        expect(storedRow('gamelog.event', { ...row, type: 'GPS' })).toEqual({ created_at: 'c', data: 'd', rowId: 3 });
    });
});

describe('the lookup type-to-table map', () => {
    it("maps every literal `'…' AS type` to the table its subquery reads", () => {
        for (const { type, table, where } of expectFound(found.literal, "`'…' AS type` columns")) {
            expect(LOOKUP_TYPE_TABLES[type], `${type} at ${where}`).toBe(table);
        }
    });

    it('maps the values of every stored type column to a table that stores one', () => {
        const tables = new Set(
            expectFound(found.storedTables, 'subqueries that select a stored type column').map(({ table }) => table)
        );
        for (const { type, where } of expectFound(found.storedValues, 'stored type values')) {
            expect(tables.has(LOOKUP_TYPE_TABLES[type]), `${type} at ${where}`).toBe(true);
        }
        for (const table of tables) {
            expect(Object.values(LOOKUP_TYPE_TABLES), table).toContain(table);
        }
    });

    it('lists every type the hand-built lookup rows carry', () => {
        for (const { type, where } of expectFound(found.objectTypes, '`type:` properties')) {
            expect(Object.keys(LOOKUP_TYPE_TABLES), `${type} at ${where}`).toContain(type);
        }
    });

    it('lists nothing the lookups no longer produce', () => {
        const produced = new Set(
            [...found.literal, ...found.storedValues, ...found.objectTypes].map(({ type }) => type)
        );
        for (const type of Object.keys(LOOKUP_TYPE_TABLES)) {
            expect(produced.has(type), type).toBe(true);
        }
    });

    it('is covered by every set table', () => {
        const lookupTables = new Set(Object.values(LOOKUP_TYPE_TABLES));
        for (const table of Object.values(ROW_SET_TABLES)) {
            expect(lookupTables.has(table), table).toBe(true);
        }
    });

    it('answers a lookup row by its type', () => {
        expect(lookupRowTable('OnPlayerLeft')).toBe('gamelog_join_leave');
        expect(lookupRowTable('constructor')).toBeUndefined();
        expect(lookupRowTable(7)).toBeUndefined();
    });
});

describe('the client router', () => {
    it('has a route for every set, to the store that shows its table', () => {
        expect(Object.keys(ROW_ROUTES).toSorted()).toEqual([...RowSet.options].toSorted());
        for (const [set, table] of Object.entries(ROW_SET_TABLES)) {
            expect(ROW_ROUTES[set], set).toBe(tableGroup(table) === 'feed' ? 'addFeedEntry' : 'addGameLog');
        }
    });

    it('hears of every feed and game-log lookup the manifest lets a client make', () => {
        const lookups = expectFound(
            Object.keys(DB_MANIFEST).filter((method) => /^(lookup|search)(Feed|GameLog)Database$/.test(method)),
            'feed and game-log lookups'
        );
        expect(Object.keys(LOOKUP_GROUPS).toSorted()).toEqual(lookups.toSorted());
        for (const method of lookups) {
            expect(DB_MANIFEST[method].class, method).toBe('read');
        }
    });
});
