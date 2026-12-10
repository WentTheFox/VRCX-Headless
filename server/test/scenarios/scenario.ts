/**
 * Registers a scenario as a Vitest test, run or skipped according to its row
 * in `status.ts` and the run set in `VRCX_SCENARIO_RUN`:
 *
 * - `pr` (the default): rows that need no large database;
 * - `nightly`: the rows that need the large database;
 * - `all`: both.
 *
 * A scenario left out of the run is still registered, as skipped, so the
 * report lists every scenario with its state.
 */
import { test } from 'vitest';

import { SCENARIOS, type ScenarioId, type ScenarioRow } from './status.ts';

export type ScenarioRun = 'pr' | 'nightly' | 'all';

export type ScenarioMode = 'run' | 'skip';

export function scenarioRun(env: NodeJS.ProcessEnv = process.env): ScenarioRun {
    const value = env.VRCX_SCENARIO_RUN?.trim() || 'pr';
    if (value !== 'pr' && value !== 'nightly' && value !== 'all') {
        throw new Error(`VRCX_SCENARIO_RUN must be pr, nightly or all (got "${value}")`);
    }
    return value;
}

export function scenarioMode(row: ScenarioRow, run: ScenarioRun): ScenarioMode {
    const large = row.largeDatabase === true;
    return run === 'all' || (run === 'pr') !== large ? 'run' : 'skip';
}

/**
 * @param timeoutMs Defaults to the integration config's test timeout
 */
export function scenario(id: ScenarioId, title: string, body: () => Promise<void> | void, timeoutMs?: number) {
    const row: ScenarioRow = SCENARIOS[id];
    if (!row) {
        throw new Error(`${id} has no row in status.ts`);
    }
    const register = scenarioMode(row, scenarioRun()) === 'run' ? test : test.skip;
    register(`${id}: ${title}`, body, timeoutMs);
}
