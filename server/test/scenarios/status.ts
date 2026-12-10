/**
 * Every scenario, and which need the large database. A scenario file
 * registers its tests through `scenario()` (`scenario.ts`), which reads its
 * row here. S28 has no row: it is a release-candidate checklist in
 * `docs/release.md`, not a test.
 *
 * `largeDatabase` rows need the large-database generator and run nightly
 * only.
 */
export type ScenarioRow = {
    largeDatabase?: true;
};

export const SCENARIOS = {
    S1: {},
    // Passes: the server is the one writer, and the app's resync rebuilds quietly.
    S2: {},
    S3: {},
    S4: {},
    // Passes: only the server answers an invite request, and every client shows its toast.
    S5: {},
    S6: {},
    // The device-ingest rows pass: the server stores the game-log rows of a desktop's lines, once each, across
    // restarts, outages, resends and replays. A device's open session is the server's game, so the API path writes no
    // world join while it is open, and does again once a close rule ends it.
    S7: {},
    S8: {},
    S9: {},
    S10: {},
    // Passes: a client that stops reading is closed with 4001.
    S11: {},
    S12: {},
    // S13 and S27 pass: statements run in the writer worker, off the server's event loop.
    S13: { largeDatabase: true },
    // Passes: no client sends a non-GET of its own; the pipeline's side effects are the server's.
    S14: {},
    S15: {},
    S16: {},
    S17: {},
    S18: {},
    // Pass: a repeat gets the stored reply, and the app's link retries with the same request id.
    S19: {},
    // Pass: a repeat after a restart is answered from the request record.
    S20: {},
    S21: {},
    // Passes: a change the link could not confirm is reported, then settled once the server is back.
    S22: {},
    S23: {},
    S24: {},
    // Passes: the desktop that has VRChat's settings takes the backup; the server never does.
    S25: {},
    // Passes: a backlog is processed only by the server it was sent to, which stores its rows.
    S26: {},
    S27: { largeDatabase: true },
    S29: {},
    S30: { largeDatabase: true },
    S31: {},
    S32: {},
    // Passes: the line that throws is stored as a dead letter and acknowledged, and ingest goes on to store the next.
    S33: {},
    S34: {},
    S35: {},
    S36: {},
    S37: {},
    S38: {},
    S39: {},
    S40: {},
    S41: {},
    S42: {},
    S43: {},
    S44: {}
} satisfies Record<string, ScenarioRow>;

export type ScenarioId = keyof typeof SCENARIOS;
