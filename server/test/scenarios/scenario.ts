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
 *
 * An expected failure counts only when its body stops at a step whose feature
 * is not built yet ({@link isNotBuiltYet}). Any other error fails the test, as
 * does a body that passes: its row should then be turned to `passing`.
 */
import { test } from 'vitest';

import { NotBuiltYet } from '../harness/scripted-client.ts';
import { DeviceRequestError } from '../harness/scripted-device.ts';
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
 * Whether `err` is how the harness reports a route or RPC target the server
 * does not have yet: a device route answered 404, the sync channel's upgrade
 * answered 404 or cut without an answer (how the server treats an upgrade to
 * a path it does not serve), the `request` RPC target unknown, or
 * `/api/health` answered 404, or a step that says so itself ({@link NotBuiltYet}),
 * such as a wait for a sync message the server does not send yet. A route
 * that exists and refuses (401, 403, 500) is not one of these.
 */
export function isNotBuiltYet(err: unknown): boolean {
    if (err instanceof NotBuiltYet) {
        return true;
    }
    if (err instanceof DeviceRequestError) {
        return err.status === 404;
    }
    if (!(err instanceof Error)) {
        return false;
    }
    const { message } = err;
    const code = (err.cause as NodeJS.ErrnoException | undefined)?.code;
    return (
        /^Sync channel upgrade refused: 404$/.test(message) ||
        (message.startsWith('Sync channel upgrade cut without an answer: ') && code === 'ECONNRESET') ||
        /^RPC request\.\w+ failed: \d+ Unknown RPC target: "request"$/.test(message) ||
        message.startsWith('GET /api/health answered 404: ')
    );
}

/** An expected failure's body: passes only when the body stops at a feature not built yet. */
export function expectingNotBuilt(body: () => Promise<void> | void): () => Promise<void> {
    return async () => {
        try {
            await body();
        } catch (err) {
            if (isNotBuiltYet(err)) {
                return;
            }
            throw err;
        }
        throw new Error('The scenario passed: turn its row in status.ts to passing');
    };
}

/**
 * @param timeoutMs Defaults to the integration config's test timeout
 */
export function scenario(id: ScenarioId, title: string, body: () => Promise<void> | void, timeoutMs?: number) {
    const row: ScenarioRow = SCENARIOS[id];
    if (!row) {
        throw new Error(`${id} has no row in status.ts`);
    }
    const name = `${id}: ${title}`;
    const mode = scenarioMode(row, scenarioRun());
    const register = { skip: test.skip, fails: test, run: test }[mode];
    register(name, mode === 'fails' ? expectingNotBuilt(body) : body, timeoutMs);
}
