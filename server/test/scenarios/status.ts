/**
 * Every scenario's phase and state. A scenario file registers its tests
 * through `scenario()` (`scenario.ts`), which reads its row here: a row in
 * `expected-failure` runs as `test.fails`, so the suite reports it without
 * failing, and the acceptance pull request of each phase turns its rows to
 * `passing`. S28 has no row: it is a release-candidate checklist in
 * `docs/release.md`, not a test.
 *
 * `largeDatabase` rows need the large-database generator and run nightly
 * only, as do the expected failures.
 */
export type ScenarioPhase = 0 | 1 | 2 | 3 | '4A' | '4B';

export type ScenarioRow = {
    phase: ScenarioPhase;
    state: 'passing' | 'expected-failure';
    largeDatabase?: true;
};

const expected = (phase: ScenarioPhase): ScenarioRow => ({ phase, state: 'expected-failure' });

export const SCENARIOS = {
    S1: expected(3),
    S2: expected(3),
    S3: expected(3),
    S4: expected(3),
    S5: expected(3),
    S6: expected(3),
    S7: expected('4B'),
    S8: expected('4B'),
    S9: expected('4B'),
    S10: expected('4B'),
    S11: expected(2),
    S12: expected(2),
    // Passes today: the time-slicer in front of `window.SQLite` covers it.
    S13: { phase: 1, state: 'passing', largeDatabase: true },
    S14: expected(3),
    S15: expected(3),
    S16: expected(3),
    S17: expected('4B'),
    S18: expected('4B'),
    S19: expected(2),
    S20: expected(2),
    S21: expected(2),
    S22: expected(2),
    S23: expected('4B'),
    S24: expected('4B'),
    S25: expected('4A'),
    S26: expected('4A'),
    S27: { ...expected(1), largeDatabase: true },
    S29: expected(2),
    S30: { ...expected('4B'), largeDatabase: true },
    S31: expected('4B'),
    S32: expected('4B'),
    S33: expected('4A'),
    S34: expected(3),
    S35: expected(2),
    S36: expected(0),
    S37: expected(0),
    S38: expected(3),
    S39: expected(3),
    S40: expected(3),
    S41: expected(3),
    S42: expected(0),
    S43: expected(0),
    S44: expected(0)
} satisfies Record<string, ScenarioRow>;

export type ScenarioId = keyof typeof SCENARIOS;
