/**
 * Every scenario's state, and the feature it waits for. A scenario file
 * registers its tests through `scenario()` (`scenario.ts`), which reads its
 * row here: a row in `expected-failure` runs as `test.fails`, so the suite
 * reports it without failing, and the pull request that completes a feature
 * turns its rows to `passing`. S28 has no row: it is a release-candidate checklist in
 * `docs/release.md`, not a test.
 *
 * `largeDatabase` rows need the large-database generator and run nightly
 * only, as do the expected failures.
 */
/**
 * What makes a scenario pass: the server's access checks, the database
 * worker, the resumable sync channel, the commit gate, and device ingest,
 * first as a dry run beside the desktop's own writes, then as the writer.
 */
export type ScenarioFeature =
    | 'access-control'
    | 'database-worker'
    | 'sync-channel'
    | 'commit-gate'
    | 'device-ingest-dry-run'
    | 'device-ingest';

export type ScenarioRow = {
    waitsFor: ScenarioFeature;
    state: 'passing' | 'expected-failure';
    largeDatabase?: true;
};

const expected = (waitsFor: ScenarioFeature): ScenarioRow => ({ waitsFor, state: 'expected-failure' });

export const SCENARIOS = {
    S1: expected('commit-gate'),
    S2: expected('commit-gate'),
    S3: expected('commit-gate'),
    S4: expected('commit-gate'),
    S5: expected('commit-gate'),
    S6: expected('commit-gate'),
    S7: expected('device-ingest'),
    S8: expected('device-ingest'),
    S9: expected('device-ingest'),
    S10: expected('device-ingest'),
    // Passes: a client that stops reading is closed with 4001.
    S11: { waitsFor: 'sync-channel', state: 'passing' },
    S12: expected('sync-channel'),
    // Passes: statements run on the writer worker, off the main thread.
    S13: { waitsFor: 'database-worker', state: 'passing', largeDatabase: true },
    S14: expected('commit-gate'),
    S15: expected('commit-gate'),
    S16: expected('commit-gate'),
    S17: expected('device-ingest'),
    S18: expected('device-ingest'),
    S19: expected('sync-channel'),
    // Pass: a repeat after a restart is answered from the request record.
    S20: { waitsFor: 'sync-channel', state: 'passing' },
    S21: { waitsFor: 'sync-channel', state: 'passing' },
    S22: expected('sync-channel'),
    S23: expected('device-ingest'),
    S24: expected('device-ingest'),
    S25: expected('device-ingest-dry-run'),
    S26: expected('device-ingest-dry-run'),
    S27: { ...expected('database-worker'), largeDatabase: true },
    S29: expected('sync-channel'),
    S30: { ...expected('device-ingest'), largeDatabase: true },
    S31: expected('device-ingest'),
    S32: expected('device-ingest'),
    S33: expected('device-ingest-dry-run'),
    S34: expected('commit-gate'),
    // Passes: a resume over the replay limit is refused whole, and the web client catches up once.
    S35: { waitsFor: 'sync-channel', state: 'passing' },
    S36: expected('access-control'),
    S37: expected('access-control'),
    S38: expected('commit-gate'),
    S39: expected('commit-gate'),
    S40: expected('commit-gate'),
    S41: expected('commit-gate'),
    S42: expected('access-control'),
    S43: expected('access-control'),
    S44: expected('access-control')
} satisfies Record<string, ScenarioRow>;

export type ScenarioId = keyof typeof SCENARIOS;
