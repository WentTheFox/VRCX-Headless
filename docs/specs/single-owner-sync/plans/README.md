# Implementation plans

[Spec](../README.md) · [Delivery plan](../10-delivery-plan.md)

The spec says what to build and why. These plans say how, one pull request at a time, in merge order. Each plan lists:

- the real files to change;
- the patch or overlay route for each upstream edit;
- the tests and scenarios its pull requests turn green;
- the documents each pull request must update;
- the release kind, rollback, and a "done when" checklist.

Written on 9 December 2026 against `main` at `cb6845e2`, with `vrcx/` at `3db59411` plus the patches.

| Plan                                                               | Spec tasks                 | Pull requests                                | Release                  |
| ------------------------------------------------------------------ | -------------------------- | -------------------------------------------- | ------------------------ |
| [phase-0a-security.md](phase-0a-security.md)                       | 0.1a–c, 0.2, 0.3, 0.4, 0.6 | P0S-01 to P0S-11 (P0S-03 folded into P0S-01) | MINOR                    |
| [phase-0b-tooling-and-harness.md](phase-0b-tooling-and-harness.md) | 0.5, 0.7–0.16              | P0T-01 to P0T-20                             | mostly none; 0.11b MINOR |
| [phase-1-database-worker.md](phase-1-database-worker.md)           | 1.1–1.6, SP7               | P1-01 to P1-12                               | one MINOR                |
| [phase-2-sync-channel.md](phase-2-sync-channel.md)                 | 2.0–2.10, SP3              | P2-00 to P2-14                               | one MINOR                |
| [phase-3-commit-gate.md](phase-3-commit-gate.md)                   | 3.1–3.6, SP2               | P3-01 to P3-13                               | MINOR                    |
| [phase-4-device-channel.md](phase-4-device-channel.md)             | 4.1–4.7, releases A and B  | P4-01 to P4-13 (+ P4-08a)                    | MINOR (A, then B)        |
| [phase-5-snapshot-and-docs.md](phase-5-snapshot-and-docs.md)       | 5.1–5.4                    | P5-01 to P5-05                               | MINOR (P5-01, P5-02)     |

## Where to start

1. **P0T-01** (release planner, 0.14). It merges before every other phase-0 pull request, so that tooling is not classed as a server release and the security fixes are ([10 §2](../10-delivery-plan.md)).
2. **The rest of phase 0a and 0b in parallel, ordered by dependency, not urgency.** The security items are rated low, as defence in depth: every RPC caller is the signed-in owner, and the holes matter only if something already runs script in a client ([13 §1.3](../13-access-control.md), decision D15). Start the chains later phases wait on:
   - **P0S-02 → P0S-04** (update repository, then `server/src/rpc-access.ts`), which phases 2, 3 and 5 build on, then P0S-05 to P0S-07;
   - **P0S-08** (`synchronous=FULL`) before phase-1's P1-01;
   - **P0S-01** (bound-parameters patch, table-prefix rule, RPC type checks and the scan) and the 0.1c chain before phase-1's P1-07;
   - **P0S-09 → P0S-10** (request hardening) before phase-4's P4-02.
3. The security plan's scenarios are covered by `server/test` tests (and, for the patch, an overlay `*.fork.test.js`) until the 0.11a harness (P0T-09, P0T-10) exists.
4. **SP4** (P0T-14) must have an answer before phase 1 starts, and **SP6/SP8** (P0T-15, P0T-16) before phase 4.

## Decisions for the owner

The list in [10 §8](../10-delivery-plan.md) is the record; this table maps each decision to the pull request it blocks. Ids are the plans' own.

**Taken on 9 December 2026:**

| Id    | Decision                                                                                                                                                                                      | Plan     |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| D14   | Bound parameters for the `db` target's value sites, in a new upstream patch, `patches/security/parameterise-user-queries.patch`, offered upstream; the RPC type checks stay as a second layer | P0S-01   |
| D15   | The RPC routes are rated low, defence in depth; they stay in phase 0, ordered by dependency                                                                                                   | phase 0a |
| 0a-R1 | `getAvatarHistory` is covered: in the patch, the RPC type checks and S42                                                                                                                      | P0S-01   |
| 0a-R2 | `initUserTables` accepts a well-formed user id the server confirms: its signed-in user's, or the one its own `auth/user` call returns, so switching saved accounts works                      | P0S-01   |

**Open.** Each blocks the pull request named. The plans follow the recommendation until the owner decides.

| Id       | Question                                                                                                                                              | Blocks                   | Recommendation                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| 0a-R3    | How does the address policy behave behind `HTTPS_PROXY`, where the connect-time check sees the proxy's address?                                       | P0S-06                   | check the target host's resolved addresses before handing the request to the proxy, and document that it is weaker |
| 0a-R4    | What does a write to a read-only key return? Upstream writes `enablePrimaryPassword` without awaiting it, so an error becomes an unhandled rejection. | P0S-04                   | ok, nothing stored, logged; `VRCX_forkUpdateRepo` still refused with an error                                      |
| P0T-D1   | Does a change to only the root `package.json` or the lockfile cut a release?                                                                          | P0T-07                   | accept a MINOR for now, and batch phase 0's root-manifest edits into 0.10's pull request                           |
| P0T-D2   | Should `integration` become a required check?                                                                                                         | P0T-10                   | yes, for the pull-request set                                                                                      |
| D13      | Should `login` take the writer lock?                                                                                                                  | P1-05                    | yes                                                                                                                |
| D3       | Build the read worker?                                                                                                                                | P1-12                    | decided from P1-11's figures                                                                                       |
| P1-Q1    | The Node floor once the server needs SQLite 3.51.3 or later                                                                                           | P1-01                    | raise `engines` or rely on the start-up check; document the floor either way                                       |
| P1-Q2    | Pragma values: `journal_size_limit`, the `PASSIVE` and `TRUNCATE` intervals, the busy timeout                                                         | P1-06                    | 64 MiB, 5 min, 1 h, 1 s                                                                                            |
| P1-Q3    | The update loop's logged error at shutdown                                                                                                            | P1-06                    | accept it                                                                                                          |
| P1-Q4    | The read workload for the benchmark                                                                                                                   | P1-02                    | the phase 1 plan's list                                                                                            |
| D8       | Playwright in CI                                                                                                                                      | phase 2 (P2-14)          | yes, as 2.10                                                                                                       |
| P2-Q1    | Are `notification` frames derived in phase 2 (automatic replies move to the server early) or in phase 3?                                              | P2-03                    | phase 3, as 10 §1 says                                                                                             |
| P2-Q2    | What happens to a request with no `X-Vrcx-Request`?                                                                                                   | P2-10                    | dispatched, not recorded, not retried                                                                              |
| P2-Q3    | `@tsconfig/strictest`, or inline flags? The package would be new software.                                                                            | P2-01                    | inline flags                                                                                                       |
| P2-Q4    | Do duplicate rows that phase 3's gate removes count against phase 2's soak?                                                                           | phase 2 acceptance       | run the soak early; if they appear, name them as known                                                             |
| D4       | How long does the temporary auto-accept list last? It needs a server-only key or table.                                                               | P3-06                    | 12 hours, kept across restarts                                                                                     |
| P4-Q1    | Add an in-session dry run between P4-09 and P4-10?                                                                                                    | P4-10                    | yes, at least three sessions                                                                                       |
| P4-Q2    | Who may forget a device?                                                                                                                              | P4-02                    | a bearer-authenticated desktop session only                                                                        |
| P4-Q3    | The live-lookup budget and the known-missing cache's lifetime                                                                                         | P4-05                    | 30 a minute and 24 hours, each an environment variable                                                             |
| P4-Q4    | Dry-run differences only logged and counted, or also stored?                                                                                          | P4-05                    | logged and counted                                                                                                 |
| P4-Q5    | N for close rules 4 and 5, and the API-row deletion's tolerance                                                                                       | P4-06                    | 10 minutes and 60 seconds, each an environment variable                                                            |
| P5-D1–D3 | How the snapshot shows removed keys; the method name; whether the snapshot carries the redacted `savedCredentials`                                    | P5-01 (P5-D3 also P5-02) | removed keys listed with versions; `config.snapshot`; yes                                                          |

D2 (alerts tied to committed rows) is open too, but blocks no pull request: it is revisited with the figure from R7 ([10 §8](../10-delivery-plan.md)).

## Spec corrections found while planning

Each plan's last section lists, with evidence, where the spec was wrong or underspecified against the code. **All of them were folded into the spec on 9 December 2026** (13 access control, 10 tasks and decisions, 09 tests, 07 worker, 04 sync, 05 gate and settings, 06 device, 08 tooling, the appendices, 02 and 12). Each plan's list now marks its items "fixed in the spec, 9 December 2026" and keeps open only what is not.

The ones that changed a design, all folded in:

- **13 §4.4.** A fourth injection site, `getAvatarHistory`; and, by decision D14, bound parameters in a new upstream patch in place of validation alone. The scan's rule is now "no argument reaches SQL text except the table prefix", with classes for values a method escapes itself and for templates that only build a parameter name.
- **13 §4.7.** `PUT /api/import` is bearer-only.
- **13 §4.8.** The bearer-only `/api/session/refresh` belongs in 0.4, not 4.1.
- **Clients and 4005.** A refresh re-tags sockets instead of closing them, and clients' reaction to 4005 is stated (13 §4.7).
- **SP8's premise.** `logContext.Position` is a buffered stream position stored at end of file, not a per-line offset, so the patch must count bytes per line (09 SP8).
- **10 §2 release kinds.** Tooling items are classed as server releases by today's planner until 0.14; 0.11b is MINOR.
- **Phase 3 order.** The gate switches on only after REST observation (3.3), or S38 and S39 regress. The `event` refusal ships with the client shim (10 §2 phase 3 "Order").
- **Live Game Log in phase 3.** Rows from `user` game-log writers are pushed too (05 §3.1).
- **The temporary auto-accept list** is kept in a server-only key (D4, open on its length).
- **Group instances after a resync.** The resync fetches them (04).
- **Release A, the dry run.** Capture, comparison and the refused config writes from device lines are specified (06 §4.1, 10 release A); the in-session path is decision P4-Q1.
- **The settings snapshot** and removed keys: decision P5-D1.

**Still open after the fold** (found while bringing the plans in line; see the plan named):

- **`deleteGameLogInstance` and `lookupNotificationDatabase`'s `maxEntries`** put an argument into SQL text (`gameLog.js:1597`, `notifications.js:68`), so the scan's rule fails on them, but the spec's patch does not list them. The phase-0a plan binds both in the patch ([phase-0a](phase-0a-security.md), discrepancies 16 and 17).
- **10 §2's 0.4 row** still says a refresh closes the other tabs' sockets with 4005, against 13 §4.7 ([phase-0a](phase-0a-security.md), discrepancy 12).
- **`getAvatarHistory`'s `limit`**: clamped in 13 §4.4 and appendix A §8, refused in 09 S42 and "an integer" in 10 0.1a ([phase-0a](phase-0a-security.md), discrepancy 18).
