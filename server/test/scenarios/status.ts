/**
 * Every scenario's state, and the feature it waits for. A scenario file
 * registers its tests through `scenario()` (`scenario.ts`), which reads its
 * row here: a row in `expected-failure` passes only when its body stops at a
 * step whose feature is not built yet, so the suite reports it without
 * failing, and the pull request that completes a feature turns its rows to
 * `passing`. S28 has no row: it is a release-candidate checklist in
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
const passing = (waitsFor: ScenarioFeature): ScenarioRow => ({ waitsFor, state: 'passing' });

export const SCENARIOS = {
    S1: passing('commit-gate'),
    // Passes: the server is the one writer, and the app's resync rebuilds quietly.
    S2: passing('commit-gate'),
    S3: passing('commit-gate'),
    S4: passing('commit-gate'),
    // Passes: only the server answers an invite request, and every client shows its toast.
    S5: passing('commit-gate'),
    S6: passing('commit-gate'),
    S7: expected('device-ingest'),
    S8: expected('device-ingest'),
    // S9, S10 and S32 pass: a device's open session is the server's game, so the API path writes no world join while
    // it is open, and does again once a close rule ends it. Their rows from device lines wait for ingest to store them.
    S9: passing('device-ingest'),
    S10: passing('device-ingest'),
    // Passes: a client that stops reading is closed with 4001.
    S11: { waitsFor: 'sync-channel', state: 'passing' },
    S12: passing('sync-channel'),
    // S13 and S27 pass: statements run in the writer worker, off the server's event loop.
    S13: { ...passing('database-worker'), largeDatabase: true },
    // Passes: no client sends a non-GET of its own; the pipeline's side effects are the server's.
    S14: passing('commit-gate'),
    S15: passing('commit-gate'),
    S16: passing('commit-gate'),
    S17: expected('device-ingest'),
    S18: expected('device-ingest'),
    // Pass: a repeat gets the stored reply, and the app's link retries with the same request id.
    S19: passing('sync-channel'),
    // Pass: a repeat after a restart is answered from the request record.
    S20: { waitsFor: 'sync-channel', state: 'passing' },
    S21: { waitsFor: 'sync-channel', state: 'passing' },
    // Passes: a change the link could not confirm is reported, then settled once the server is back.
    S22: passing('sync-channel'),
    S23: expected('device-ingest'),
    S24: expected('device-ingest'),
    // Passes: the desktop that has VRChat's settings takes the backup; the server never does.
    S25: passing('device-ingest-dry-run'),
    // Passes: a backlog is processed only by the server it was sent to, as a dry run that reports what it computed.
    S26: passing('device-ingest-dry-run'),
    S27: { ...passing('database-worker'), largeDatabase: true },
    S29: passing('sync-channel'),
    S30: { ...expected('device-ingest'), largeDatabase: true },
    S31: expected('device-ingest'),
    S32: passing('device-ingest'),
    // Passes: the line that throws is stored as a dead letter and acknowledged, and ingest goes on.
    S33: passing('device-ingest-dry-run'),
    S34: passing('commit-gate'),
    S35: passing('sync-channel'),
    S36: passing('access-control'),
    S37: passing('access-control'),
    S38: passing('commit-gate'),
    S39: passing('commit-gate'),
    S40: passing('commit-gate'),
    S41: passing('commit-gate'),
    S42: passing('access-control'),
    S43: passing('access-control'),
    S44: passing('access-control')
} satisfies Record<string, ScenarioRow>;

export type ScenarioId = keyof typeof SCENARIOS;
