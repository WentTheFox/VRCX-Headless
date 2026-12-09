/**
 * Registers a scenario as a Vitest test, run, expected to fail, or skipped
 * according to its row in `status.ts` and the run set in `VRCX_SCENARIO_RUN`:
 *
 * - `pr` (the default): rows that pass and need no large database;
 * - `nightly`: the expected failures, and the rows that need the large database;
 * - `all`: both.
 *
 * A scenario left out of the run is still registered, as skipped, so the
 * report lists every scenario with its state.
 */
import { test } from 'vitest';

import { SCENARIOS, type ScenarioId, type ScenarioRow } from './status.ts';

export type ScenarioRun = 'pr' | 'nightly' | 'all';

export type ScenarioMode = 'run' | 'fails' | 'skip';

export function scenarioRun(env: NodeJS.ProcessEnv = process.env): ScenarioRun {
    const value = env.VRCX_SCENARIO_RUN?.trim() || 'pr';
    if (value !== 'pr' && value !== 'nightly' && value !== 'all') {
        throw new Error(`VRCX_SCENARIO_RUN must be pr, nightly or all (got "${value}")`);
    }
    return value;
}

export function scenarioMode(row: ScenarioRow, run: ScenarioRun): ScenarioMode {
    const inPr = row.state === 'passing' && !row.largeDatabase;
    const inNightly = row.state === 'expected-failure' || row.largeDatabase === true;
    const runs = run === 'all' || (run === 'pr' ? inPr : inNightly);
    if (!runs) {
        return 'skip';
    }
    return row.state === 'expected-failure' ? 'fails' : 'run';
}

/**
 * @param timeoutMs Defaults to the integration config's test timeout
 */
export function scenario(id: ScenarioId, title: string, body: () => Promise<void> | void, timeoutMs?: number) {
    const row = SCENARIOS[id] as ScenarioRow | undefined;
    if (!row) {
        throw new Error(`${id} has no row in status.ts`);
    }
    const name = `${id}: ${title}`;
    const mode = scenarioMode(row, scenarioRun());
    if (mode === 'skip') {
        test.skip(name, body);
    } else if (mode === 'fails') {
        test.fails(name, body, timeoutMs);
    } else {
        test(name, body, timeoutMs);
    }
}
