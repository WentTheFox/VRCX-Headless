# Phase 5 plan: settings snapshot and the final documents pass

Implementation plan for phase 5 of the [single-owner sync spec](../README.md). Phase 5 gives each client every settings key it may read in one RPC, with its version, and answers `configRepository` reads from that snapshot instead of one RPC per key ([05 §8.6](../05-commit-gate.md)). It then checks that every earlier phase left the documents true, that the README's "What this fork adds" matches what users now get, and it makes the boundary and dead-code checks block pull requests. The spec says what and why; this file says how, one pull request at a time.

- **Spec tasks:** 5.1, 5.2, 5.3, 5.4 ([10 §2, phase 5](../10-delivery-plan.md)).
- **Prerequisites:**
  - phase-0a's 0.1c PR: the one config read function and the server-only key list in `server/src/rpc-access.ts` ([13 §4.3](../13-access-control.md)). 5.1 cannot start without it.
  - phase-0b's 0.10 PR (dependency-cruiser, knip, report-only) and 0.11a to 0.11c (harness, headless client, scenario S36).
  - phase-2's 2.1 (`shared/protocol`, `shared/protocol/access.ts`), 2.3 (`shared/link`) and 2.6 (resync step 3, "read the cached settings again").
  - phase-3's 3.5 (`config_version`, `{value, version}` read replies, `base` on writes, the key-to-field table).
  - phase-4's 4.7 for P5-03, P5-04 and P5-05 only: the agent channel's removal changes the dead-code report and most of the documents.
- **Release kinds:** P5-01 and P5-02 are MINOR (server RPC; `shared/**` and the link are MINOR from 0.14). P5-03, P5-04 and P5-05 produce no release, unless P5-03's clean-up touches server or client code (then as the planner derives) ([docs/release.md](../../../release.md) "Server/Docker versioning").

## 1. Pull requests

### P5-01 Server: the settings snapshot RPC

Spec: 5.1 (server half). Depends on: 0.1c, 2.1, 3.5.

The snapshot is one new method on the existing `config` target. It is not a new target: [05 §8.1](../05-commit-gate.md) rules out a separate settings target, and the `config` target already carries the session and access checks.

**Changes**

- `shared/protocol/access.ts` (from 2.1): add `'snapshot'` to `CONFIG_METHODS`. It takes no arguments. The contract test of [13 §6](../13-access-control.md) ("methods the client shims send ⊆ allow-lists") then covers it.
- `shared/protocol/` schema module (appendix B's home after 2.1): add `ConfigSnapshot` as [appendix B §1](../appendix-b-schemas.md) gives it, including its tombstone entry, `{ removed: true, version }` with no `value`, for a key removed since it was last written (open decision P5-D1, recommended; if the owner takes the alternative, the snapshot carries the hub's `seq` instead, [04 §7.1](../04-sync-channel.md)). Bump `PROTOCOL` (0.14: every MINOR of the plan bumps it).
- `server/src/http/config-snapshot.ts` (new; `server/src/http/` is the folder [08 §1](../08-structure-and-tooling.md) gives the RPC and its access lists). Exports `buildConfigSnapshot(handle)`:
  - One read through the database gateway (phase 1's read call, not `handle.sqlite` directly, per 1.2's rule): `SELECT key, value FROM configs` left-joined with `config_version` (3.5), plus the `config_version` rows with no `configs` row (removed keys).
  - Strip the `config:` prefix that `transformKey` adds (`vrcx/src/services/config.js:6-8`). Keys are already lowercased there.
  - Each entry goes through 0.1c's read function in `server/src/rpc-access.ts`. A server-only key is left out entirely. `savedCredentials` is the redacted copy. The read-only overrides apply: `enableprimarypassword` (stored lowercased) reads `'false'`.
  - A value whose `Buffer.byteLength` exceeds 64 KiB keeps its entry and version, without `value`. Reuse the constant: move `MAX_INLINE_VALUE_BYTES` (`server/src/config-sync.ts:28`, or wherever 2.5 left the relay) into `shared/protocol` and import it from both places, so the relay and the snapshot cannot disagree.
  - A stored `'undefined'` string is sent as it is. The client treats it as missing, as `getString` does (`config.js:42`).
- `server/src/rpc.ts` (by then the `config` target is 0.1c's wrapper, not `handle.configRepository`, `rpc.ts:47`): route `config.snapshot` (the name of open decision P5-D2, recommended) to `buildConfigSnapshot`. The do-not-store list of 2.7 gains `config.snapshot`, as [appendix B §1](../appendix-b-schemas.md) says: the reply can be large and is never repeated by `request.status`.
- `server/src/rpc.ts` header comment: name the snapshot method.

**Tests**

- `server/test/config-snapshot.test.ts` (new): a server-only key in mixed case is absent; `savedCredentials` equals the getter's redacted copy byte for byte; `enableprimarypassword` reads `'false'` when stored `'true'`; a 64 KiB + 1 byte value has a version and no value; a removed key is a tombstone with its version; a key never versioned reads version 0; the `config:` prefix is stripped; the reply parses with `ConfigSnapshot`.
- S36 (the scenario file 0.11c adds, extended by 0.1c): add the snapshot as a fourth read path. For a server-only key, `savedCredentials` and `enablePrimaryPassword`, the snapshot entry equals what the getter returns ([09 §2, S36](../09-tests.md)). S36 already passes; this keeps it passing with the new path.
- `server/test/rpc.test.ts`: `config.snapshot` is accepted with no arguments, refused with arguments; any other new method name on `config` is still refused.
- Measure once, by hand, on a copy of the owner's database (AGENTS.md §6.3): `pnpm run server -- query "SELECT count(*), sum(length(value)) FROM configs" --db=<copy>`. Record the figures in the PR. If the reply is over 1 MiB, see §4, risk 1.

**Docs**

- `server/src/rpc.ts` header; `server/README.md` "Security notes" (`server/README.md:244`): the snapshot is another read path under the same redaction.
- AGENTS.md §4 "Config KV" row (`AGENTS.md:205`) is changed in P5-02, when clients use it.

**Release / rollout**

MINOR. Additive: clients of the previous MINOR never call it. Rollback is a redeploy of the previous image; P5-02's clients must not be left facing it (§5 rule of [10](../10-delivery-plan.md): the desktop is downgraded by hand, the web bundle follows the server from 0.6).

**Done when**

- [ ] `pnpm run typecheck`, `pnpm run lint`, `pnpm run format:check`
- [ ] `pnpm run test:server`, `pnpm test`
- [ ] the strict `shared/protocol` project from 2.1 passes
- [ ] `node scripts/check-upstream-format.mts`, `pnpm run vrcx:check` (no upstream file touched)
- [ ] `node scripts/coverage.mts --base=main`; `shared/protocol` stays at 90%, `server/src/http` at its floor
- [ ] the `integration` job passes S36 with the snapshot path
- [ ] the boot test starts `serve` against a scratch database

### P5-02 Clients answer config reads from the snapshot

Spec: 5.1 (client half, "the client shim answers reads from it and takes it again on resync"). Depends on: P5-01 released in the same or an earlier MINOR, 2.3, 2.6, 3.5.

**Changes**

- `shared/link/config-cache.ts` (new). One pure module both clients use; it imports nothing from `vrcx/` (the boundary rule of [08 §2](../08-structure-and-tooling.md)). Today the two shims are copies of each other (`client-web/shims/config.ts`, `client-desktop/shims/config.ts`); this ends the copy for the read path. It holds, per normalised key (`String(key).toLowerCase()`), the stored string, its version, and a state: `present`, `missing`, `tooLarge` or `pending` (written by this client while a snapshot is in flight). It exports:
  - `loadSnapshot(reply)`: applies a `ConfigSnapshot`. An entry replaces the cached one only if its version is greater than or equal to the cached version. A key in `pending` is not touched. A cached key absent from the snapshot becomes `missing` only if its cached version is not newer than the snapshot read (tombstones, decision P5-D1, carry that version).
  - typed reads that reproduce `vrcx/src/services/config.js`: `getString` returns the default for `null`, absent or `'undefined'` (`:42`); `getBool` is `value === 'true'` (`:67-78`); `getInt` and `getFloat` parse and fall back to the default on `NaN` (`:89-116`); `getObject` parses JSON, keeps the raw string on a parse failure, and returns the default unless the result is an object (`:121-135`); `getArray` returns the default unless the result is an array (`:146-152`). Each returns `{ hit: false }` for a `tooLarge` key or `savedcredentials`, so the shim reads it over RPC.
  - `recordWrite(key, storedString, version)`: what each setter stores, built as `config.js` builds it (`String(value)`; `'true'`/`'false'` for `setBool`; `JSON.stringify` for `setObject`/`setArray`). Today the shims cache the typed value under the raw key (`client-web/shims/config.ts:126`), so `getString` after `setBool` returns a boolean and a key written as `VRCX_X` misses a read of `vrcx_x`. Storing the string fixes both.
  - `applyConfigMessage(message)`: the `config` message path ([04 §2](../04-sync-channel.md)), with the same version rule.
- `client-web/shims/config.ts` and `client-desktop/shims/config.ts`: the `#variants`/`#written` maps (`client-web/shims/config.ts:37-38`, `client-desktop/shims/config.ts:13-14`) are replaced by one `ConfigCache`. Every getter first awaits `#ready`, a single promise for the first `config.snapshot` call, started on the first read (so store initialisers, which read about 540 keys at start, wait for one RPC instead of making hundreds). On a hit the value is returned with no RPC; a miss (`tooLarge`, `savedCredentials`) uses today's per-key RPC and records `{value, version}` as 3.5 does. If the snapshot call fails, the reads waiting for it fail as any RPC does, and the next read asks for it again (per-key reads go to the same server over the same link, so a fallback to them would fail with it). The signatures stay byte-identical (invariant 4). `savedCredentials` is never cached ([13 §4.2](../13-access-control.md)).
- The `applyRemote` method (`client-web/shims/config.ts:48`) delegates to `applyConfigMessage`, keyed lowercased.
- The resync's step 3 ([04 §7.1](../04-sync-channel.md)), built in 2.6 as an action the client seam shims inject into the link: it takes the snapshot again instead of re-reading each cached key. The action diffs the new snapshot against the cache and passes each changed key to the `config` message handler (today `handleConfigFrame`, `client-web/shims/config-sync.ts:72`; by then 3.5's table-driven handler), which applies a live setting or shows the reload prompt. It runs while the incoming `config` messages are held (step 1); the held ones are then delivered (step 7) under the version rule, so a held message older than the snapshot changes nothing.

**Tests**

- `server/test/config-cache.test.ts` (new; client shim tests live in `server/test/` today, for example `server/test/stream-reconnect.test.ts`, until 08 §5's `client-shims` project exists):
  - typed-getter parity: a fast-check property that, for any stored string and default, each typed read gives what `ConfigRepository` from `vrcx/src/services/config.js` gives against an in-memory `sqliteService` stub. This is the test that fails at a sync if upstream changes a getter's rule;
  - version rule: an older snapshot entry does not replace a newer cached one; a `pending` key survives a snapshot; a tombstone clears an older cached value and not a newer one;
  - `recordWrite` stores what each setter would store;
  - case: a write to `VRCX_X` is read back by `vrcx_x`.
- `server/test/config-shim.test.ts` (new, or the `client-web/shims/config.test.ts` 13 §6 names, wherever 0.1c put it): a cold shim makes one `config.snapshot` call for any number of concurrent reads; a `tooLarge` key and `savedCredentials` go over RPC every time; a failed snapshot fails the waiting reads and the next read asks for it again; the desktop shim behaves the same through `client-desktop/shims/config-dispatch.ts` in headless mode, and local mode still returns upstream's `configRepository` (`config-dispatch.ts:10`).
- Scenario (the integration project of 0.11a): a headless client boots against the server and makes exactly one `config.snapshot` call and no per-key `config.get*` call except for `savedCredentials` and keys over 64 KiB. A second client's write reaches the first through a `config` message and is not undone by a resync that follows.
- Resync: a scenario in which a key is changed, then removed, while a client is resyncing; afterwards the client reads it as missing.
- S34 still passes: the `base` the shim sends comes from the snapshot's version.

**Docs**

- AGENTS.md §4 "Config KV" row (`AGENTS.md:205`): "settings snapshot at connect, then `config` messages; per-key RPC only for values over 64 KiB and `savedCredentials`; `shared/link/config-cache.ts`".
- AGENTS.md §1 "Who owns what", Settings row (`AGENTS.md:79`): drop "small device-local allowlist", which does not exist ([13 §7](../13-access-control.md)), if 0.1c has not already.
- Header comments of both config shims (they still say "phase 4" and "phase 5" of the old server plan, `client-web/shims/config.ts:2`, `client-desktop/shims/config.ts:2`).
- `docs/known-limitations.md`, "Two settings stores" bullet: unchanged in substance; add that a client reads settings from a snapshot taken at connect and on resync.

**Release / rollout**

MINOR (the link and `shared/**` are MINOR from 0.14). A client of this release needs P5-01's server; from phase 2 a server of another MINOR refuses it with 4002, and from 2.4 a newer desktop checks the server's MINOR before connecting. No operator step. Rollback: redeploy the previous image; the web bundle follows; a desktop is downgraded by hand.

**Done when**

- [ ] every check of P5-01's list
- [ ] the new property test runs at least 1,000 cases in CI
- [ ] `pnpm run build-web` and the Electron build (`client-desktop.yaml`, triggered by `shared/**` since 2.1) pass, with `scripts/check-client-bundle.ts`
- [ ] by hand: a browser and the desktop start against a server with the owner's database copy; the Settings dialog shows the same values as before; DevTools shows one `config.snapshot` request at start

### P5-03 Boundary and dead-code checks made blocking

Spec: 5.4. Depends on: 0.10 (both tools report-only), 4.7 (the agent channel removed, which changes the dead-code report).

**Changes**

- Clear what the two reports still list, in this PR if the fixes are small, otherwise one PR per tool first:
  - dependency-cruiser: every importer of `vrcx/src/**` outside the allowed folders of [08 §2](../08-structure-and-tooling.md) has moved (`server/src/upstream/`, `host/`, `db/`, the client seam shims). The "allowed until moved" list in the dependency-cruiser config (17 files on 9 December 2026, [08 §2](../08-structure-and-tooling.md)) should be empty by now; any entry left is either moved here (a move with no other change is its own commit, [08 §1](../08-structure-and-tooling.md)) or kept with a reason in the config comment.
  - knip: remove unused files and exports, or add a reasoned `ignore` entry. Check the entries for alias-only shims: phases 2 to 4 delete and rename shims (`client-web/shims/stream-frames.ts`, `stream-reconnect.ts`, `current-instance-sync.ts`, `client-desktop/shims/agent-rpc.ts`, `pipeline-relay.ts`), and an entry for a deleted file must go.
- The workflow 0.10 adds (phase-0b names it): remove `continue-on-error` / the report-only flag from the dependency-cruiser and knip jobs.
- `scripts/git-hooks.mts`: add both to `CHECKS` (`scripts/git-hooks.mts:44`), triggered on changes under the fork paths (`server/`, `shared/`, `client-web/`, `client-desktop/`, `scripts/`) and on `package.json`.
- Owner action, outside the repository: add both jobs to the required status checks of the `main` ruleset (`gh api repos/WentTheFox/VRCX-Headless/rulesets`). Record in the PR that it was done.

**Tests**

- None new. The PR shows both tools failing on a deliberate violation (a fork file importing `vrcx/src/stores/index.js` from `shared/link`; an unused export) in a throwaway commit, then passing.

**Docs**

- AGENTS.md §1 "Repository layout", `.githooks` row (`AGENTS.md:94`): lists the two new checks.
- AGENTS.md §6.3 verify list (`AGENTS.md:293`): add the dependency-cruiser and knip commands.
- [08 §5](../08-structure-and-tooling.md) rows "Boundaries" and "Dead code" say "then blocking"; nothing to change in the spec.

**Release / rollout**

None, unless a fix touches code (then as derived). Roll back by restoring `continue-on-error` and removing the required checks.

**Done when**

- [ ] both tools exit 0 on `main` with this PR applied
- [ ] the deliberate-violation commit failed both jobs (linked in the PR)
- [ ] both jobs are required in the ruleset
- [ ] `pnpm run typecheck`, `lint`, `format:check`, `test:server`, `pnpm test`, coverage

### P5-04 Final documents pass

Spec: 5.2. Depends on: P5-02, P5-03, and every PR of phases 0 to 4.

**Changes**

Run the checklist of §6 below against the repository and fix what it finds. Each phase should already have done its part (10 §1, "Documentation goes with the change"). This PR fixes only what was missed. A miss in a patch message is fixed by editing the commit in `vrcx/` and `pnpm run vrcx:export` (AGENTS.md §5), never by a second patch.

- AGENTS.md §1, §3.3, §3.7, §4 (seam table and alias table), §6.2, §6.3, §7, §8.
- `docs/known-limitations.md`: "One desktop agent at a time" (`docs/known-limitations.md:10`) becomes the seat rule ([06 §5.4](../06-device-channel.md)): one desktop holds the device seat; a second desktop connects as a client and sends no game-log events; "release seat" is offered on the desktop only.
- The messages of the patches the plan changed: for each, `pnpm run vrcx:which <file>` and read the message against the code (list in §6).
- `server/README.md`, `docs/release.md`, `client-desktop/README.md`.
- `patches/README.md`: the topic list, including `security` (0.1a), unless upstream has taken that patch.
- Spec folder: [README](../README.md) status line, "Nothing here is implemented", becomes a short note that the plan is implemented, with the release in which each phase shipped. The spec stays as the design record.

**Tests**

- `grep` checks run in the PR description, each expected to find nothing: `/api/stream`, `/api/agent`, `agent channel`, `agent.ts`, `feed-dedup`, `group-instance-relay`, `sqlite-pacer`, `onceForRow`, `vrcx-headless-config-changed` in AGENTS.md, `docs/`, `server/README.md`, `client-desktop/README.md` and fork code comments (except the spec folder and `CHANGELOG.md`).
- Every file path named in AGENTS.md exists (a short script in the PR description, not committed).

**Docs**

This PR is the docs.

**Release / rollout**

None (docs only, `docs/release.md:18-21`).

**Done when**

- [ ] every box of §6 is ticked, with the PR that did it, or this PR
- [ ] `pnpm run format:check` (Markdown is formatted by oxfmt)
- [ ] `pnpm run vrcx:check` if a patch message changed

### P5-05 README "What this fork adds" checked

Spec: 5.3. Depends on: P5-04 (can share a branch with it if the owner prefers one docs PR).

**Changes**

`README.md` "What this fork adds" (`README.md:17-70`). Check that these four were added by their phase, in the right sub-list, as one short user-facing bullet each (the AGENTS.md rule):

- live Game Log in the browser (phase 4, release B);
- settings that apply at once on every device (3.5, and P5-02);
- game-log data that survives a server or client restart (phase 4, release B);
- saved changes that are confirmed, or reported as not saved or unknown (2.7).

Also check the bullets the plan changes rather than adds, which 5.3 now lists:

- "Fork update checker ... the repository to update from is configurable" (`README.md:47`): from 0.1b the repository is set by the operator (`VRCX_UPDATE_REPO`).
- "Automatic VRChat settings backup, stored server-side" (`README.md:45`): the desktop takes it from 4.5.
- "Temporary auto-accept ... survives an app restart or update, but not a system restart" (`README.md:59`): as D4 decided in 3.4.
- "Browser client ... kept in sync with the server over an event stream" (`README.md:24`) and "Current Instance view" (`README.md:63`): still true; check the wording.

**Tests**

None.

**Release / rollout**

None.

**Done when**

- [ ] each bullet above checked against [12](../12-today-and-after.md) and the shipped behaviour
- [ ] `pnpm run format:check`

## 2. Order and parallelism

```
P5-01 ──> P5-02 ──┐
P5-03 ────────────┼──> P5-04 ──> P5-05
```

- P5-01 can start as soon as 0.1c, 2.1 and 3.5 are merged; it does not wait for phase 4.
- P5-02 follows P5-01 and needs it released in the same or an earlier MINOR. It can also start before phase 4.
- P5-03 waits for 4.7 and can run in parallel with P5-01 and P5-02.
- P5-04 and P5-05 come last. They may be one branch.

## 3. Phase acceptance

[10 §2](../10-delivery-plan.md)'s phase 5 "Accept" line, by PR:

| Acceptance item                                                                                                                                          | PR           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| S36 passes with the snapshot as a fourth read path: server-only keys absent, `savedCredentials` redacted, `enablePrimaryPassword` `false`                | P5-01        |
| Typed reads from the snapshot equal upstream's `ConfigRepository` for any stored value (property test)                                                   | P5-02        |
| A booting client makes one `config.snapshot` call and per-key reads only for values over 64 KiB and `savedCredentials`                                   | P5-02        |
| The resync takes the snapshot again; a key changed or removed during a resync is read correctly afterwards; S34 still passes                             | P5-02        |
| All earlier phases' scenarios still pass (S1 to S44, except S28, which is one-off)                                                                       | P5-01, P5-02 |
| dependency-cruiser and knip are clean and required                                                                                                       | P5-03        |
| AGENTS.md, `docs/known-limitations.md`, `server/README.md`, `docs/release.md` and the changed patches' messages match the code; the §6 checklist is done | P5-04        |
| README "What this fork adds" lists the four user-visible changes and no bullet the plan made untrue                                                      | P5-05        |

## 4. Risks and open questions

1. **Snapshot size.** Every key goes in one reply. Per-account keys (`VRCX_friendNumber_*`, `VRCX_lastStoreTime_*` and the like) grow with use. P5-01 measures it on the owner's database. If the reply is over about 1 MiB, the snapshot leaves out key families no client reads at start (by prefix, in `config-snapshot.ts`, with a test), and those fall back to per-key reads.
2. **First read waits for the snapshot.** Every getter awaits one RPC before the first store initialises. That is one round trip instead of hundreds, so start-up should be faster, but a failed or slow snapshot delays everything. The link's RPC timeout and retry window bound it; a failed snapshot fails the waiting reads, and the next read asks for it again.
3. **Version comparison needs versions for every key.** Keys written before 3.5 have version 0. A `config` message for such a key carries 1 or more, so the rule holds. If 3.5's `config_version` does not keep a row for a removed key, tombstones are not possible and decision P5-D1 must take its alternative.
4. **The docs pass finds code that is wrong, not just text.** P5-04 fixes text only. A finding that needs code becomes its own PR, linked from P5-04.

**Decisions to take before a PR starts** (owner; open decisions P5-D1 to P5-D3 in [10 §8](../10-delivery-plan.md), with these recommendations):

- **P5-D1, before P5-01:** how a client tells a removed key from a key it never had, when a snapshot races `config` messages. Recommended: tombstones in the snapshot (`{ removed: true, version }`, from `config_version`). Alternative: the snapshot carries the sync hub's `seq` at the time of the read, and the client drops `config` messages with a lower `seq`. Tombstones need nothing from the hub and keep the rule per key.
- **P5-D2, before P5-01:** the method name. This plan uses `config.snapshot`, the name [appendix B §1](../appendix-b-schemas.md) proposes; [13 §4.2](../13-access-control.md) does not list it yet (§5).
- **P5-D3, before P5-02:** whether the snapshot carries `savedCredentials` at all. The shims never answer it from a cache ([13 §4.2](../13-access-control.md)), so it is sent only to make S36's "same value on every path" hold. Recommended: send it (redacted), so S36 compares a real value, and never read it from the cache.

## 5. Spec discrepancies

Checked against the corrected spec on 9 December 2026.

**Fixed in the spec, 9 December 2026:**

1. **How `getObject` and `getArray` parse.** [05 §8.6](../05-commit-gate.md) now says they parse inside `ConfigRepository` and fall back to the default (`vrcx/src/services/config.js:121-152`).
2. **Removed keys and held `config` messages.** [Appendix B §1](../appendix-b-schemas.md) gives `ConfigSnapshot` a tombstone entry, and appendix B §4 keeps a removed key's `config_version` row; [04 §7.1](../04-sync-channel.md) step 3 and §7.2 say how held messages are reconciled with the snapshot (open decision P5-D1).
3. **`savedCredentials` in the snapshot.** [Appendix B §1 and §3.3](../appendix-b-schemas.md) and [05 §8.6](../05-commit-gate.md) agree: the snapshot carries the redacted copy for S36 and the shims never answer a read of it from a cache (open decision P5-D3).
4. **Phase 5's "Accept" line.** [10 §2](../10-delivery-plan.md) now has one, matching §3 of this plan.
5. **5.2 and 5.3 widened.** [10 §2](../10-delivery-plan.md) items 5.2 and 5.3 name the AGENTS.md sections, the other documents and the three README bullets the plan makes untrue, and point at §6 of this plan.
6. **Splitting an item.** [10 §1](../10-delivery-plan.md) says an item is a unit of work, not one pull request, and gives 5.1's server-then-client split as its example; item 5.1 says so too.
7. **Who makes the checks blocking.** [10 §2](../10-delivery-plan.md) item 5.4 does it, and names the ruleset change as the owner's.
8. **Coverage floor for `shared/link`.** [10 §1](../10-delivery-plan.md) and [08 §5](../08-structure-and-tooling.md) set 80%, from 2.3, and say `shared/link` holds the config cache from 5.1.
9. **Key case and typed values in today's shim cache.** [05 §8.6](../05-commit-gate.md) describes both (`client-web/shims/config.ts:111-133`) and says 5.1 fixes them.

**Still open:**

1. **The method name in 13.** [Appendix B §1 and §3](../appendix-b-schemas.md) propose `config.snapshot` and put it on the do-not-store list, but [13 §4.2](../13-access-control.md)'s `config` methods and [13 §4.4.1](../13-access-control.md)'s do-not-store sentence do not mention it, and 13 §4.2 is the allow-list's authority (appendix B §3). Fix: once P5-D2 is decided, add `snapshot` (no arguments, from task 5.1) to 13 §4.2 and the reply to 13 §4.4.1's do-not-store list. (13 §3 lists what clients use today, so it rightly leaves the snapshot out.)

## 6. Per-phase documentation duty: checklist for P5-04

Each phase was to update these in the same PR as its change (10 §1). P5-04 ticks each box, naming the PR that did it, or fixes it. Line numbers are as of `main` at `cb6845e2`.

### Phase 0

- [ ] 0.1a: the new `patches/security/parameterise-user-queries.patch` (bound parameters in `getAvatarHistory`, `setFriendLogCurrentArray` and `getAllUserStats`) has a message recording intent: a plain security fix, offered upstream, dropped at the sync after upstream takes it; if upstream has taken it, the patch is gone and `patches/series` no longer lists it. `patches/README.md` lists the `security` topic ([13 §7](../13-access-control.md)). The header and messages of `server/src/rpc-db-policy.ts` describe the table-prefix rule (an id the server confirms, decision 0a-R2) and the type checks as a second layer; [appendix A §8](../appendix-a-database-methods.md) is reflected in code comments. AGENTS.md §6.2 says a new `${…}` in `src/services/database/` that reaches SQL text fails the contract scan and is bound in the `security` patch, and names the scan's reviewed table. The threat model of [13 §1.3](../13-access-control.md) (severity low, defence in depth) is what `server/README.md`'s security notes say, without calling these fixes urgent.
- [ ] 0.1b: `server/README.md` "Environment" (`server/README.md:161`) has `VRCX_UPDATE_REPO` and `VRCX_ALLOW_CLIENT_UPDATE_REPO`; `docs/known-limitations.md` "The fork updater" says the repository is the operator's; README "Fork update checker" (`README.md:47`) no longer says the repository is configurable in Settings; the release notes of that MINOR carry the behaviour change ([13 §4.6](../13-access-control.md)).
- [ ] 0.1c: AGENTS.md §1 diagram "VRChat REST (undici + tough-cookie)" (`AGENTS.md:25`) stays as it is (the global `fetch` is Node's undici; no `undici` dependency, decision 0a-R5); §1 Settings row (`AGENTS.md:79`) and `server/src/config-sync.ts:9-10` no longer mention a "device-local allowlist"; AGENTS.md §4 "VRChat HTTP" row names the `Execute`-only allow-list; `server/src/rpc.ts` header (`rpc.ts:1-35`) no longer says every `WebApi` method is reachable; `server/README.md` names no address policy (`VRCX_RPC_BLOCK_PRIVATE` and `VRCX_RPC_ALLOWED_PRIVATE_HOSTS` are gone), and its security note "`/api/rpc` exposes the full ... surface" (`server/README.md:250`) is rewritten ([13 §7](../13-access-control.md)).
- [ ] 0.2: comments in `server/src/user-cache.ts`, `entity-cache.ts`, `shims/webapi.ts` state the VRChat-host rule.
- [ ] 0.4: `server/README.md` has `VRCX_PUBLIC_ORIGIN` and the reverse-proxy note; the `server/src/http-auth.ts` header no longer says revocation is in memory only; AGENTS.md §6.3 expected schema differences (`AGENTS.md:315`) list `revoked_session`.
- [ ] 0.5: AGENTS.md §6.3 coverage command still right.
- [ ] 0.6: `docs/known-limitations.md` "The server's web client bundle" says an installed bundle of another MINOR is skipped.
- [ ] 0.7, 0.10: AGENTS.md §1 `.githooks` row (`AGENTS.md:94`) lists the new checks; `scripts/git-hooks.mts` `CHECKS` has them.
- [ ] 0.8: AGENTS.md §6.3 has `tsc -p tsconfig.upstream-contract.json`.
- [ ] 0.11b: AGENTS.md §6.2 names the fourth alias map, `server/test/harness/client-aliases.ts`.
- [ ] 0.12: AGENTS.md §6.2's seven items that became tests ([10 §6.2](../10-delivery-plan.md)) say so, naming the test; the boot test replaces the manual boot (`AGENTS.md:285`).
- [ ] 0.13: AGENTS.md §6.2 has "re-run SP4's offline replay" with its command.
- [ ] 0.14: `docs/release.md` "Server/Docker versioning" lists the new MINOR paths and the protocol-version bump.
- [ ] 0.15: `docs/decisions/` exists, one MADR record per decided D-id; AGENTS.md §1 repository layout has a row for it.
- [ ] 0.16: if SP8 adopted the position, the new `Dotnet/LogWatcher.cs` patch's message records intent ([10 §6.1](../10-delivery-plan.md)).

### Phase 1

- [ ] AGENTS.md §3.3 (`AGENTS.md:138-150`): the pacer paragraph is replaced by the worker and gateway; `scopeDatabaseCalls` named in `server/src/db/`; `flushPacedSQLite` gone.
- [ ] AGENTS.md §3.7 (`AGENTS.md:189`): the "synchronous work holding the event loop" note still accurate for the server's own code.
- [ ] AGENTS.md §1 repository layout and [08 §1](../08-structure-and-tooling.md) folders (`server/src/db/`) as built.
- [ ] D13's outcome in AGENTS.md §7 (`login` and the writer lock) and `server/README.md` "Commands".

### Phase 2

- [ ] AGENTS.md §1 diagram (`AGENTS.md:30`): "client channel (RPC + state stream)" names `/api/sync`; the "Language" paragraph (`AGENTS.md:85`) and the repository layout include `shared/`.
- [ ] AGENTS.md §4 "Pipeline WS" row (`AGENTS.md:207`): `/api/sync` and the link, not `/api/stream`, `client-desktop/shims/pipeline-relay.ts` or `src-electron/serverConnection.js`'s stream socket.
- [ ] AGENTS.md §6.3 expected schema differences list `rpc_request`.
- [ ] `server/README.md:118` ("`/api/stream` has no pipeline events") and its `/api/health` documentation (2.8).
- [ ] `docs/release.md`: close code 4002 and the desktop's MINOR check before connecting (2.4).
- [ ] `patches/split-seams/desktop-client-connects-to-server.patch` (and the other preload patches `vrcx:which src-electron/preload.js` lists) rewritten, not added to, for the sync entries ([10 §6.1](../10-delivery-plan.md)).
- [ ] New `patches/fork-hooks/resync-alert-mute.patch`, its message recording intent; `patches/README.md` topic list mentions it.
- [ ] README: "saved changes that are confirmed" bullet (2.7).
- [ ] `soak.yaml` and (if D8) Playwright named in AGENTS.md §6.3 or `docs/development.md`.

### Phase 3

- [ ] AGENTS.md §4 "DB repository" row (`AGENTS.md:204`): no `feed-dedup.ts` after 3.6; the manifest named.
- [ ] AGENTS.md §4 "Config KV" row (`AGENTS.md:205`): `{value, version}` and `base`.
- [ ] AGENTS.md §6.2: "`handlePipeline` gained event types" (`AGENTS.md:283`) points at the relay-policy test; the judgement items of [10 §6.2](../10-delivery-plan.md) are listed.
- [ ] AGENTS.md §6.3: `config_version` in the expected schema differences.
- [ ] AGENTS.md §7: `dedupe-group-changes` kept, with "for rows stored before 3.6".
- [ ] `docs/known-limitations.md` "Settings sync prompts a reload instead of applying live" rewritten for the key-to-field table (3.5).
- [ ] New `patches/fork-hooks/` old-print hook for `src/stores/gallery.js`, its message recording intent (3.4, D9).
- [ ] README: "settings that apply at once" (3.5); "Temporary auto-accept" bullet (`README.md:59`) matches D4.
- [ ] `client-desktop/README.md` names `temp-auto-accept-dispatch.ts` if it lists the dispatchers.

### Phase 4

- [ ] AGENTS.md §1 diagram: "agent channel (logs up, commands down)" becomes the device channel; "Who owns what" row "Provided to the server over the agent channel" (`AGENTS.md:82`); the OS table's "agent channel" (`AGENTS.md:48`).
- [ ] AGENTS.md §3.7 `AppApi` row (`AGENTS.md:183`): the native answer table, not a forwarding `Proxy`.
- [ ] AGENTS.md §4 rows "Daemon" (`:208`), "Native globals" (`:209`), "Native capabilities → server" (`:210`); alias table clock row (`:230`) reads the device registry.
- [ ] AGENTS.md §6.3: `device`, `device_dead_letter`, `device_api_location` in the expected schema differences.
- [ ] AGENTS.md §7 (`:333`) and §8 (`:350`): no "agent".
- [ ] AGENTS.md §1 repository layout, `client-desktop/**` row (`AGENTS.md:98`): "device reader and outbox", not "Desktop-agent shims".
- [ ] `docs/known-limitations.md`: "One desktop agent at a time" (`:10`) becomes the seat rule; the `speechSynthesis` bullet no longer cites the agent channel.
- [ ] `patches/other-features/automatic-vrchat-settings-backup.patch` message rewritten to the new intent (4.5); README "Automatic VRChat settings backup, stored server-side" (`README.md:45`) updated.
- [ ] Any new `Dotnet/LogWatcher.cs` patch (a lock around `Update()`) has an intent message.
- [ ] README: "live Game Log in the browser" and "game-log data that survives a restart" (release B); "Current Instance view" (`README.md:63`) still accurate after 4.7.
- [ ] `server/README.md`: the device seat in `/api/health`, the four bearer-only `/api/device/*` routes, the desktop-only "release seat" and "forget device", and the environment variables of [06 §13](../06-device-channel.md) as decided (P4-Q3, P4-Q5).

### Phase 5

- [ ] P5-01: `server/src/rpc.ts` header; `server/README.md` security notes.
- [ ] P5-02: AGENTS.md §4 "Config KV" row; both config shim headers; `docs/known-limitations.md` "Two settings stores".
- [ ] P5-03: AGENTS.md `.githooks` row and §6.3.
