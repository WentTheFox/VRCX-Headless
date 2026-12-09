import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { DeviceRequestError } from '../harness/scripted-device.ts';
import { expectingNotBuilt, isNotBuiltYet, scenarioMode, scenarioRun } from './scenario.ts';
import { SCENARIOS, type ScenarioFeature, type ScenarioRow } from './status.ts';

/**
 * The feature each scenario waits for, kept here as a second copy of the
 * plan's list: a row that moves must change both.
 */
const WAITS_FOR: Record<string, readonly string[]> = {
    'access-control': ['S36', 'S37', 'S42', 'S43', 'S44'],
    'database-worker': ['S13', 'S27'],
    'sync-channel': ['S11', 'S12', 'S19', 'S20', 'S21', 'S22', 'S29', 'S35'],
    'commit-gate': ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S14', 'S15', 'S16', 'S34', 'S38', 'S39', 'S40', 'S41'],
    'device-ingest-dry-run': ['S25', 'S26', 'S33'],
    'device-ingest': ['S7', 'S8', 'S9', 'S10', 'S17', 'S18', 'S23', 'S24', 'S30', 'S31', 'S32']
};

describe('scenario status', () => {
    const rows = Object.entries(SCENARIOS) as [string, ScenarioRow][];

    it('has rows', () => {
        expect(rows.length).toBeGreaterThan(0);
    });

    it('has exactly one row for each of S1 to S44 except S28', () => {
        const expectedIds = Array.from({ length: 44 }, (_, i) => `S${i + 1}`).filter((id) => id !== 'S28');
        expect(rows.map(([id]) => id).toSorted()).toEqual(expectedIds.toSorted());
    });

    it('names the feature each scenario waits for', () => {
        const byFeature = new Map<string, string>();
        for (const [feature, ids] of Object.entries(WAITS_FOR)) {
            for (const id of ids) {
                byFeature.set(id, feature);
            }
        }
        for (const [id, row] of rows) {
            expect(row.waitsFor, id).toBe(byFeature.get(id));
        }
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
    const row = (state: ScenarioRow['state'], largeDatabase?: true): ScenarioRow => ({
        waitsFor: 'access-control',
        state,
        ...(largeDatabase ? { largeDatabase } : {})
    });

    it('a pull request runs the passing rows that need no large database', () => {
        expect(scenarioMode(row('passing'), 'pr')).toBe('run');
        expect(scenarioMode(row('passing', true), 'pr')).toBe('skip');
        expect(scenarioMode(row('expected-failure'), 'pr')).toBe('skip');
    });

    it('nightly runs the expected failures, as failing tests, and the large-database rows', () => {
        expect(scenarioMode(row('expected-failure'), 'nightly')).toBe('fails');
        expect(scenarioMode(row('passing', true), 'nightly')).toBe('run');
        expect(scenarioMode(row('expected-failure', true), 'nightly')).toBe('fails');
        expect(scenarioMode(row('passing'), 'nightly')).toBe('skip');
    });

    it('all runs everything', () => {
        expect(scenarioMode(row('passing'), 'all')).toBe('run');
        expect(scenarioMode(row('passing', true), 'all')).toBe('run');
        expect(scenarioMode(row('expected-failure'), 'all')).toBe('fails');
    });

    it('reads the run set from VRCX_SCENARIO_RUN, pr by default, and refuses anything else', () => {
        expect(scenarioRun({})).toBe('pr');
        expect(scenarioRun({ VRCX_SCENARIO_RUN: 'nightly' })).toBe('nightly');
        expect(() => scenarioRun({ VRCX_SCENARIO_RUN: 'weekly' })).toThrow(/pr, nightly or all/);
    });
});

describe('expected failures', () => {
    const cut = (code: string) =>
        new Error('Sync channel upgrade cut without an answer: socket hang up', {
            cause: Object.assign(new Error('socket hang up'), { code })
        });

    it('count only a route or RPC target the server does not have yet', () => {
        expect(isNotBuiltYet(new DeviceRequestError('/api/device/hello', 404, '{"ok":false}'))).toBe(true);
        expect(isNotBuiltYet(new Error('Sync channel upgrade refused: 404'))).toBe(true);
        expect(isNotBuiltYet(cut('ECONNRESET'))).toBe(true);
        expect(isNotBuiltYet(new Error('RPC request.status failed: 200 Unknown RPC target: "request"'))).toBe(true);
        expect(isNotBuiltYet(new Error('GET /api/health answered 404: {"ok":false}'))).toBe(true);
    });

    it('do not count a route that exists and refuses, or any other error', () => {
        for (const status of [401, 403, 500]) {
            expect(isNotBuiltYet(new DeviceRequestError('/api/device/events', status, 'refused'))).toBe(false);
            expect(isNotBuiltYet(new Error(`Sync channel upgrade refused: ${status}`))).toBe(false);
            expect(isNotBuiltYet(new Error(`GET /api/health answered ${status}: refused`))).toBe(false);
        }
        expect(isNotBuiltYet(cut('ECONNREFUSED'))).toBe(false);
        expect(isNotBuiltYet(new Error('Sync channel upgrade cut without an answer: socket hang up'))).toBe(false);
        expect(isNotBuiltYet(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
        expect(isNotBuiltYet(new Error('expected 2 to be 1'))).toBe(false);
        expect(isNotBuiltYet(new Error('Condition not met within 30000 ms'))).toBe(false);
        expect(isNotBuiltYet(new Error('RPC db.addGPSToDatabase failed: 200 Unknown RPC target: "db"'))).toBe(false);
        expect(isNotBuiltYet(new Error('RPC request.status failed: 500 Internal error'))).toBe(false);
        expect(isNotBuiltYet(new Error('Sync channel closed before hello: 1006'))).toBe(false);
        expect(isNotBuiltYet('Sync channel upgrade refused: 404')).toBe(false);
    });

    it('pass when the body stops at a missing feature, and fail on any other error or a pass', async () => {
        await expect(
            expectingNotBuilt(() => {
                throw new Error('GET /api/health answered 404: x');
            })()
        ).resolves.toBeUndefined();
        await expect(
            expectingNotBuilt(() => {
                throw new TypeError('not a function');
            })()
        ).rejects.toThrow(TypeError);
        await expect(expectingNotBuilt(() => {})()).rejects.toThrow(/turn its row in status.ts to passing/);
    });
});
