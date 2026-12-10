import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { scenarioMode, scenarioRun } from './scenario.ts';
import { SCENARIOS, type ScenarioRow } from './status.ts';

describe('scenario status', () => {
    const rows = Object.entries(SCENARIOS) as [string, ScenarioRow][];

    it('has rows', () => {
        expect(rows.length).toBeGreaterThan(0);
    });

    it('has exactly one row for each of S1 to S44 except S28', () => {
        const expectedIds = Array.from({ length: 44 }, (_, i) => `S${i + 1}`).filter((id) => id !== 'S28');
        expect(rows.map(([id]) => id).toSorted()).toEqual(expectedIds.toSorted());
    });

    it('marks the large-database scenarios', () => {
        expect(rows.filter(([, row]) => row.largeDatabase).map(([id]) => id)).toEqual(['S13', 'S27', 'S30']);
    });
});

const SCENARIO_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Every `scenario('S…', …)` call in the scenario files, as [id, file], read with TypeScript's parser. */
function registeredScenarios(): [string, string][] {
    const files = readdirSync(SCENARIO_DIR).filter((name) => name.endsWith('.integration.test.ts'));
    const found: [string, string][] = [];
    for (const file of files) {
        const source = ts.createSourceFile(
            file,
            readFileSync(path.join(SCENARIO_DIR, file), 'utf8'),
            ts.ScriptTarget.Latest
        );
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'scenario') {
                const [id] = node.arguments;
                if (!id || !ts.isStringLiteralLike(id)) {
                    throw new Error(`${file}: a scenario() call whose id is not a string literal`);
                }
                found.push([id.text, file]);
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

describe('scenario files', () => {
    it('register each scenario of status.ts exactly once, in one file', () => {
        const found = registeredScenarios();
        expect(found.length).toBeGreaterThan(0);
        const filesById = new Map<string, string[]>();
        for (const [id, file] of found) {
            filesById.set(id, [...(filesById.get(id) ?? []), file]);
        }
        for (const id of Object.keys(SCENARIOS)) {
            expect(filesById.get(id), id).toHaveLength(1);
        }
        expect([...filesById.keys()].filter((id) => !Object.hasOwn(SCENARIOS, id))).toEqual([]);
    });
});

describe('scenario run sets', () => {
    const plain: ScenarioRow = {};
    const large: ScenarioRow = { largeDatabase: true };

    it('a pull request runs the rows that need no large database, and nightly the rest', () => {
        expect(scenarioMode(plain, 'pr')).toBe('run');
        expect(scenarioMode(large, 'pr')).toBe('skip');
        expect(scenarioMode(plain, 'nightly')).toBe('skip');
        expect(scenarioMode(large, 'nightly')).toBe('run');
    });

    it('all runs everything', () => {
        expect(scenarioMode(plain, 'all')).toBe('run');
        expect(scenarioMode(large, 'all')).toBe('run');
    });

    it('reads the run set from VRCX_SCENARIO_RUN, pr by default, and refuses anything else', () => {
        expect(scenarioRun({})).toBe('pr');
        expect(scenarioRun({ VRCX_SCENARIO_RUN: 'nightly' })).toBe('nightly');
        expect(() => scenarioRun({ VRCX_SCENARIO_RUN: 'weekly' })).toThrow(/pr, nightly or all/);
    });
});
