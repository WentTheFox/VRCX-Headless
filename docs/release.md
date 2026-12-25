## 10. Releases and the container

> Container, versioning, cutting a release, desktop artifacts and CI caching.

### The container

`server/Dockerfile` (build context: the **repo root**, with `vrcx-patched/` prepared by `pnpm run vrcx:apply`) is published by `.github/workflows/server-docker.yaml` to `ghcr.io/<owner>/vrcx-headless-server` for `linux/amd64` and `linux/arm64`. User docs: `server/README.md`.

- The image installs `server/package.json`, not `vrcx-patched/package.json` (upstream keeps everything in `devDependencies`). Its layout (`/app/{node_modules,vrcx-patched/src,server}`) mirrors a checkout so `vrcx-patched/src/**`'s bare imports resolve the same way. Versions are therefore stated twice; `server/scripts/check-deps.ts` checks them in CI.
- Every dependency is pure JS (`node:sqlite` is built in), so Alpine/musl is safe and the QEMU arm64 build is cheap.
- A discarded stage runs `pnpm run build-web` for `build/html-web`, pinned to `--platform=$BUILDPLATFORM` so it builds once, not per arch.
- CI smoke-tests the native-arch image (`migrate --create`, `--help`, a real `serve` answering `GET /` and `/api/*`) before publishing.

### Server/Docker versioning

**`<vrcx-date-no-dots>.<minor>.<patch>`**, real semver with the VRCX base as the major: `20260718.1.0` is the first fork release on VRCX 2026.07.18. The fixed-width date sorts as an integer.

- **MINOR**: anything that needs the server redeployed (`server/**`, the shared `src/services/**` data layer, schema changes, anything the server executes or serves), and the wire modules: `shared/**`, the client RPC codec and database shims (`client-{web,desktop}/shims/{rpc-client,agent-rpc,database}.ts`), `client-desktop/device/**` and `src-electron/serverConnection.js`. They are client code, but a PATCH would let a client speak a protocol its server does not.
- **PATCH**: client code outside the wire modules (UI, `src-electron/**`, `client-desktop/**`, `Dotnet/**`, client shims), and the Home Assistant integration (`custom_components/**`, `hacs.json`), which HACS installs from the release. Resets on the next MINOR. The desktop updater relies on this split (§9).

A MINOR that changes a message on `/api/sync` also raises `PROTOCOL` in `shared/protocol/version.ts`. The server closes a client of another protocol with code 4002, whose reason says which side is newer and gives the server's version, and the client stops reconnecting and says so. A desktop also compares its own MAJOR.MINOR with the server's (`GET /api/update-info`) before it opens the socket or sends an RPC: an app newer than its server sends nothing ([`architecture/sync-channel.md`](architecture/sync-channel.md)).

The bump is **derived from the changed files** by `server/scripts/release-plan.ts`, in the Release Plan workflow. Unrecognised paths count as server, since an unneeded redeploy is cheap and a client-only build against unbumped server code is not. A new upstream date in `vrcx-patched/Version` (a `vrcx:bump` to a new release) restarts at `<new-date>.1.0`. A patch counts as the upstream paths it touches, an overlay file as its path in `vrcx-patched/`, and any other pin move as a server change. Docs, tests and release tooling produce no release, nor does the fork's root tooling the image never loads (`scripts/**`, `.githooks/**`, `tsconfig*.json`, the knip and dependency-cruiser configs, `server/vitest*.config.ts`, `*.d.ts`, `pyproject.toml`).

Sources:

- **`server/VERSION`**: the fork's `<minor>.<patch>`, written by the planner. `readForkVersion()`/`readForkMinorVersion()` in `server/src/globals.ts`.
- **`vrcx-patched/Version`** (upstream's file at the pin): upstream's date, also used for the Electron version stamp and the VRChat user agent (`readVersion()`; don't repurpose it).

`buildServerVersion()` joins them. It is printed by `pnpm run server -- info` and baked into the image's `org.opencontainers.image.version` label (`server-docker.yaml` computes it the same way).

Docker tags:

- `20260718.1.0`: immutable pin, on its tag push.
- `20260718.1`: latest PATCH under that MINOR, on matching tag pushes.
- `20260718`: latest build on that VRCX base, on matching tag pushes.
- `latest`: on any tag push.
- `main`, `sha-<short>`: dev builds, on every push to `main`.

A PATCH release still gets a tag and runs both release workflows (the image is republished unchanged apart from its web bundle), but nobody needs to redeploy: desktop clients self-update and the running server installs the release's web bundle (§9).

### Cutting a release

The Release Plan workflow (`.github/workflows/release-plan.yaml`) keeps one open `release/next` PR with the next version and its changelog, updated on every push to `main`. It needs the repository setting **"Allow GitHub Actions to create and approve pull requests"** (Settings → Actions → General).

1. **Review the release PR** (`gh pr list --head release/next`). Its body is exactly the GitHub release body. The rules and client-only allowlist are in `server/scripts/release-plan.ts`, pinned by `server/test/release-plan.test.ts`.
2. **Mark it ready for review, then merge it.** It is opened as a draft so the code-owner review request (and its notifications) waits until then. `.github/workflows/release-publish.yaml` tags the merge commit and dispatches `server-docker.yaml` and `desktop-release.yaml` (a `GITHUB_TOKEN` tag push starts no workflows by itself).
3. Watch: `gh run list --workflow=server-docker.yaml`, `gh run list --workflow=desktop-release.yaml`.
4. If the tag was never created, fix forward: set `server/VERSION` and tag by hand (step 5). If the tag exists but the run failed before publishing, delete it (`git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`), fix and re-tag; check the run log first. Once published, the release is immutable: cut a new one.
5. **Hand-cut tags:** set `server/VERSION`, then
   ```bash
   tag="v$(tr -d '.\n' < vrcx/Version).$(tr -d '\n' < server/VERSION)"
   git tag -a "$tag" -m "Release $tag"
   git push origin "$tag"
   ```
   Without push access from a checkout, run the **Release Tag** workflow (`.github/workflows/release-tag.yaml`) on `main` instead: it computes and pushes the tag and dispatches both release workflows. Don't do both.

### Release-candidate checks

Run once against tagged builds, not in the test suite.

**The rollback check (S28).** Before the first release in which the server writes the game log from the desktop's device channel, check a rollback from it to `v20261114.18.0`, the newest tag before it, and forward again. That release has none of the device channel: its desktop writes the game log itself through the server, as a client write, and has no outbox. Both use upstream at the same pin (`3db59411`), so the database schema version is the same and neither side migrates.

1. Run the server image and the desktop build of the new release, signed in, with the game running and a game session open on the server.
2. Cut the desktop's network for a minute while playing, so lines queue in its outbox, then stop the server with them still queued.
3. Copy the database (`VRCX.sqlite3` with its `-wal`) while the server is stopped. Start the `v20261114.18.0` server image on the same database, and install the `v20261114.18.0` desktop by hand.
4. Check the rollback:
   - the older server starts on the database and takes its lock (the same `VRCX.sqlite3.lock` file both use);
   - the tables the new release added (`device`, `device_dead_letter`, `device_api_location`, `config_version`, `rpc_request`, `revoked_session`) are left as they are and ignored; it added no column to upstream's tables;
   - the older desktop leaves the outbox folder (`device-outbox` in VRCX's data folder) untouched, and reads VRChat's log from the newest game-log row's time (upstream's `getLastDateGameLogDatabase`, at most 24 hours back), so the lines that were queued are stored from the log itself: compare the session's rows with the VRChat log;
   - no game-log row twice: the duplicate query below returns nothing;
   - a revoked session works again, since the older server keeps revocations in memory and ignores the stored ones: before step 2, sign in a test desktop or `curl` session, keep a copy of its bearer token and log it out (`/api/health` with `Authorization: Bearer <token>` answers 401); here the same request answers 200. Expected; it closes again going forward (step 6).
5. Go forward again: stop the older server, then start the new server image on the same database and the new desktop build.
6. Check the forward step:
   - the new desktop finds its outbox as it left it, says `hello` on the same stream, and sends what the server had not acknowledged; the rows the older desktop already stored are ignored by the tables' unique keys;
   - the session the new server stored before the rollback is rebuilt at boot and closed or kept by the desktop's first state event, and writes no second "left" row for a player whose leave the older desktop stored;
   - if the server answers `restart`, the desktop carries its state events and forwarded lines into a new stream, sends `hello` again and replays from the server's cursor;
   - no row twice and none missing; a setting changed during the rollback is shown by every client after it reconnects;
   - the token kept before step 2 is refused again: `/api/health` with it answers 401.

The queries, with `pnpm run server -- query "…" --db=<database>`, on the copy and after each step: the counts may only grow by the lines played since, and the duplicate query must return nothing. It groups the tables' unique keys by the second, so the same line stored twice with its time written two ways shows too.

```sql
SELECT 'location', COUNT(*) FROM gamelog_location UNION ALL
SELECT 'join_leave', COUNT(*) FROM gamelog_join_leave UNION ALL
SELECT 'event', COUNT(*) FROM gamelog_event UNION ALL
SELECT 'video_play', COUNT(*) FROM gamelog_video_play UNION ALL
SELECT 'portal_spawn', COUNT(*) FROM gamelog_portal_spawn UNION ALL
SELECT 'resource_load', COUNT(*) FROM gamelog_resource_load;

SELECT 'location', substr(created_at, 1, 19) AS at, location, COUNT(*) FROM gamelog_location
  GROUP BY at, location HAVING COUNT(*) > 1 UNION ALL
SELECT 'join_leave', substr(created_at, 1, 19) AS at, type || ' ' || display_name, COUNT(*) FROM gamelog_join_leave
  GROUP BY at, type, display_name HAVING COUNT(*) > 1 UNION ALL
SELECT 'event', substr(created_at, 1, 19) AS at, data, COUNT(*) FROM gamelog_event
  GROUP BY at, data HAVING COUNT(*) > 1;
```

Record the result in the release pull request.

### Checks owed after the release of the device channel

The first release in which the server writes the game log from desktops' lines, and keeps the game seat, was built and tested against the fake VRChat only (`docs/architecture/testing.md`). These are owed once, by the owner, on real play and real builds, and recorded in the release pull request or an issue:

1. **The dry-run comparison, on a copy of the database.** Build the server and the desktop from commit `84d89e09`, where the server runs each device line through upstream's game-log flow without storing it and compares what it would store with the desktop's own row. Run that server on a copy of `VRCX.sqlite3` (with its `-wal`) and play. `/api/health`'s `dryRun` reports the counts (`matched`, `serverOnly`, `desktopOnly`, `differs`, `explained`, `refusedWrites`), and each difference is logged at `warn` as `ingest dry-run difference`; the counts reset at each restart, so note them after each session. It passes after at least ten complete sessions with no unexplained difference that between them include a server restart mid-session, a world hop, videos, a game exit, and a session with the game log disabled (`VRCX_gameLogDisabled`). The offline counterpart, on recorded logs, is `server/scripts/gamelog-replay.ts` ([`decisions/0010`](decisions/0010-server-game-log-replay.md)).
2. **S28**, the rollback to `v20261114.18.0` and forward again, above.
3. **By hand, with a real desktop and VRChat:** Auto Change Status changes the account's status when the instance empties and fills; Discord shows the game-log location; an overlay alert appears once with the overlay setting on "Always"; on a PC without VRChat installed, a connected desktop takes no automatic settings backup and the last-backup date stays.
4. **Desktop builds, on Windows and on Linux:** the release's desktop connects in headless mode and survives a restart of the server and of itself mid-game with its outbox drained afterwards (`/api/health`); a desktop newer than its server shows the downgrade message and the server logs no RPC from it; a desktop mid-game across a server restart keeps its player list and raises no burst of alerts.
5. **A real account:** `login`, `whoami`, `pipeline` and `serve` against VRChat; on a copy of a real database, saved accounts are listed, clicking one signs in, and no reply carries a password; `migrate`, `tables` and `query` on the copy.
6. **In a browser:** cutting the server for about 90 seconds while changing a setting shows one "may not be saved" toast, then "saved" if the change reached the server before it stopped, or "never received it" if not; logging out in one tab closes the other tab's stream; behind a reverse proxy that rewrites `Host`, with `VRCX_PUBLIC_ORIGIN` set, the browser works and the desktop refreshes its session.

### Changelog

`CHANGELOG.md` is fork-only, newest first, one section per release split into "Requires a server redeploy" and "Client-only changes". Entries are merged PRs found through the GitHub API (no commit conventions needed); a direct push falls back to its subject and hash. `desktop-release.yaml` uses the section as the release body, falling back to `git log` for tags cut outside the release PR. Upstream changes live in `UPSTREAM_CHANGELOG.md` instead (§6.2).

### Desktop release artifacts

`desktop-release.yaml` runs on the same tag:

- Windows and Linux, x64 + arm64 (4 legs): `VRCX-Headless_<version>_<arch>.AppImage` and `VRCX_Headless_<version>_Setup_<arch> (win-<arch>).exe`.
- `build-web` packs `VRCX-Headless-Web_<version>.tar.gz` for the server's web-bundle updater.
- `publish-release` attaches all of them and **publishes immediately**. Releases are immutable once published, so every asset must be attached here (and adding `--draft` back is the way to get a manual check before publishing). A `release: published` event from `GITHUB_TOKEN` triggers no other workflow; a future release-triggered workflow would need a PAT or `workflow_run`.
- Windows arm64 builds on a native `windows-11-arm` runner, because `node-api-dotnet`'s prebuilt binary must match the target arch and pnpm only picks it right on a matching host.
- **.NET:** one project, `vrcx-patched/Dotnet/VRCX-Electron.csproj`; a patch adds `win-arm64` to `<RuntimeIdentifiers>`. Each leg passes `-r <rid>`, output in `vrcx-patched/build/Electron/<rid>/`. `<DefineConstants>LINUX</DefineConstants>` means "Electron build" and must stay set for every RID (§1).
- **Winget:** `publish-winget` runs after `publish-release` on tags and updates `WentTheFox.VRCX-Headless` in `microsoft/winget-pkgs` with the x64 and arm64 Setup URLs (`wingetcreate update ... --submit`). It needs the `WINGET_TOKEN` secret: a classic PAT with the `public_repo` scope (wingetcreate does not support fine-grained tokens). Without it the step logs a notice and skips; the release is unaffected. The initial manifest was submitted by hand; later versions only need the secret.
- **No macOS build.** Its runner never dispatched reliably, and electron-builder refuses self-signed macOS identities (a paid Apple Developer ID would be needed). `Dotnet/AppApi/Electron/**` also has no macOS branches.
- **No AUR package**, permanently removed.

**Windows signing (one-time setup):** `scripts/generate-self-signed-certs.sh` makes `codesign-windows.pfx` (self-signed, empty passphrase). Base64 it into the `WIN_CSC_LINK` secret; leave `WIN_CSC_KEY_PASSWORD` unset. It reduces SmartScreen friction but doesn't remove the warning. The `.pfx` holds a private key: `.gitignore` blocks it; keep it off less trusted machines.

### CI install retries and caches

- Every workflow prepares `vrcx-patched/` through `.github/actions/prepare-vrcx` (the pinned commit only, then `vrcx:apply`), usually inside `.github/actions/install-deps`: `pnpm install --frozen-lockfile` with 3 attempts, after restoring caches of Electron (`~/.cache/electron`) and electron-builder's tools (`~/.cache/electron-builder`), which otherwise come from GitHub releases on every run and have failed with transient 504s. The pnpm store is cached by `setup-node`. NuGet is deliberately not cached: a cold restore (~7 s) is as fast as restoring the cache, and the caches took ~4.7 GiB of the 10 GB budget.
- Keys: `electron-<os>-<arch>-<cache-name>-<hash of pnpm-lock.yaml>`, `cache-name` being the matrix leg id (the two Linux legs share OS and arch but download different binaries). A changed lockfile falls back by prefix.
- **Timeouts**: jobs have `timeout-minutes` at ~4x the slowest successful run (desktop legs 15 Linux / 25 win-x64 / 40 win-arm64, publish 10, `client-desktop` 20, server tests 10, image build 30), and the .NET restore/build steps 10 minutes. If a leg legitimately slows, raise its matrix `timeout` rather than removing it. `ci.yaml`'s jobs, derived from upstream's, have none.
- **`warm-caches.yaml`**: a tag run can only restore caches saved on the default branch, so releases never warm each other. This workflow runs the real build on `main` (`workflow_call` into `desktop-release.yaml`; nothing is published since `publish-release` needs a tag ref) on pushes touching the lockfile, `package.json`, `electron-builder.config.js`, the install action or these workflows; every 3 days (caches are evicted after 7 days unused); and on demand. Tagging right after a dependency bump, before it finishes, gives a cold release.
