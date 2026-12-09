## 10. The container

> Container, versioning, release cutting and desktop release artifacts. Section numbers (§5, §9, §10) are kept from the original single-file guide so cross-references stay valid.

`server/Dockerfile` (build context is the **repo root**, not `server/`), published by `.github/workflows/server-docker.yaml` to `ghcr.io/<owner>/vrcx-headless-server` for `linux/amd64` and `linux/arm64`. User-facing docs: `server/README.md`.

**Design notes:** the image installs `server/package.json`, not the root manifest — the root keeps everything in `devDependencies`, while the image layout (`/app/{node_modules,src,server}`) mirrors a dev checkout so Node resolves `src/**`'s bare imports upward exactly as locally. Dependency versions are stated twice as a result, checked by `server/scripts/check-deps.js` in CI. Every dependency is pure JS (`node:sqlite` is built into the Node binary), so Alpine/musl is safe and the arm64 build under QEMU is cheap. A third, discarded build stage runs `pnpm run prod-web` to produce the bundled web client under `build/html-web`, pinned to `--platform=$BUILDPLATFORM` so the multi-arch CI build produces it once, not once per target arch. CI builds the native-arch image, smoke-tests it (`migrate --create`, `--help`, and a real `serve` boot checking both `GET /` and `/api/*` routing) before publishing.

### Server/Docker versioning

**The release version is real semver with the VRCX base as the major component**: `<vrcx-date-no-dots>.<minor>.<patch>` — e.g. `20260718.1.0` for the first fork release built against VRCX 2026.07.18. The VRCX version is the version, not a footnote buried in build metadata (an earlier iteration of this scheme did exactly that, `<fork>+vrcx.<vrcx>`, and got corrected before it ever shipped for burying the one thing this was supposed to surface).

**MINOR and PATCH mean something specific, not just "two counters"** (changed 2026-08-25 from a single always-`.0` fork-build counter): MINOR bumps on any change that needs **this server container itself redeployed/restarted** to take effect — `server/**`, the shared `src/services/**` data layer, a DB schema/migration change, anything that changes what the server actually does or serves. PATCH bumps on a **client-only** change — desktop/web UI, `src-electron/**`, `client-desktop/**`, `Dotnet/AppApi/Electron/**` — that needs no server change at all, and resets to `0` on the next MINOR bump. This distinction is what the desktop auto-updater (§9's fork-updater write-up) actually relies on: see "Desktop client version matching" below.

The bump is **derived from the changed files**, not chosen: `server/scripts/release-plan.js` runs in the **Release Plan** workflow, classifies every change since the last tag, and computes the next version. Anything the server executes is MINOR; the explicit client-only directories (`src/components/**`, `src/views/**`, `src-electron/**`, `Dotnet/**`, the client shims, …) are PATCH; anything unrecognised counts as server, because an unnecessary redeploy is cheap and a client-only build shipped against unbumped server code is not. A change to the root `Version` file restarts the counter at `<new-date>.1.0`. Docs, tests and release tooling do not produce a release at all.

Two source files, two different reasons to change:

- **`server/VERSION`** — this fork's own release counter, now `<minor>.<patch>` (e.g. `20.3`), not a bare integer. Written by the release planner as part of the release PR, per the derived MINOR/PATCH rule above; **it restarts at `1.0` on a new upstream base by itself** (the planner takes the major from `Version`), so there is nothing to reset manually on an upstream sync (§6). `server/src/globals.js`'s `readForkVersion()` reads it; `readForkMinorVersion(forkVersion)` pulls out just the MINOR half, for the auto-updater's "same MINOR, any PATCH" matching below.
- **`Version`** (repo root, existing, untouched) — upstream's own date tag, already the source of truth for the Electron client's version stamp and the real VRChat user-agent string (`readVersion()` — do not repurpose that function for this).

`buildServerVersion(forkVersion, vrcxVersion)` (`server/src/globals.js`) combines them — strips `Version`'s dots (`2026.07.18` → `20260718`) and joins as `<that>.<forkVersion>`, where `forkVersion` already carries both the MINOR and PATCH components. Safe as a bare semver major with no leading-zero problem for the foreseeable future (the leading digit is the year's own leading digit, non-zero until year 10000), and — being fixed-width `YYYYMMDD` — it also sorts correctly as a plain integer across dates, so nothing downstream needs real semver-aware comparison to get "which is newer" right. Printed by `pnpm run server -- info` (`server version` line, alongside the dotted `Version` for readability) and baked into the image as the `org.opencontainers.image.version` label (`server/Dockerfile`'s `SERVER_VERSION` build `ARG`, computed the same way in `.github/workflows/server-docker.yaml`'s `version` step — shell `tr -d '.'` mirroring the JS `replaceAll('.', '')`).

**Release trigger is a git tag, deliberately** — `git tag v<vrcx-no-dots>.<minor>.<patch> && git push --tags` is what publishes the immutable, pinned Docker tags: this reuses the workflow's existing `on.push.tags: ['v*']` trigger and `docker/metadata-action`'s `type=semver` patterns as-is, no custom tag-generation logic needed since the version _is_ real semver now. Every ordinary push to `main` (tagged or not) still publishes/updates the floating tags below. A PATCH-only (client-only) release still gets a real tag and still runs both this workflow and `desktop-release.yaml` — the server code hasn't changed, so the image is content-identical for everything except its baked web client, just republished under the new tag; nobody has to redeploy it, because a running server installs the release's `VRCX-Headless-Web_*.tar.gz` asset itself (see "Web client auto-updates" below) and desktop clients self-update. (That asset is also why the _tag_ run matters even for PATCH: `desktop-release.yaml` publishes it with the release, before the release is published and made immutable.)

Resulting Docker tags on `ghcr.io/<owner>/vrcx-headless-server`:

| Tag                                  | Meaning                                                                                                                                     | Updates on                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `20260718.1.0` (`{{version}}`)       | Immutable pin to one exact fork release                                                                                                     | a matching tag push only        |
| `20260718.1` (`{{major}}.{{minor}}`) | Floating latest PATCH under that MINOR — genuinely moves now on every client-only release, not just a theoretical hotfix case               | a matching tag push only        |
| `20260718` (`{{major}}`)             | Floating "latest fork build against this VRCX base" — what a `vrcx-<date>` bespoke tag would have been, gotten for free from semver instead | any tag push sharing that major |
| `latest`                             | Floating absolute latest                                                                                                                    | a tag push only                 |
| `main`, `sha-<short>`                | Dev builds                                                                                                                                  | every push to `main`            |

#### Desktop client version matching

The desktop auto-updater (`server/src/update-release.js`'s `getUpdateInfo()`, §9's fork-updater write-up) does **not** look for a release matching the server's exact version — it lists this fork's GitHub releases and offers the client the highest PATCH published under the server's own `<major>.<minor>`, even if that's newer than what the server itself reports. That's deliberate, not a bug: a PATCH release never required the server to be redeployed, so a real, still-running server can correctly be several PATCHes behind the newest one available for its own MINOR. A MINOR mismatch is unaffected by this — that still only happens when the server container itself was actually rebuilt, and the client still just re-checks against whatever MINOR the new server reports.

#### Cutting a release

The version is derived, not typed. `server/scripts/release-plan.js` classifies
every change since the last fork tag by the files it touches, and the **Release
Plan** workflow (`.github/workflows/release-plan.yaml`) keeps one open
`release/next` PR with the next version and its changelog section, updated after
every push to `main`.

> The Release Plan workflow needs the repository setting **"Allow GitHub Actions
> to create and approve pull requests"** (Settings → Actions → General). The
> branch push works without it, but `gh pr create` fails.

1. **Review the release PR** (`gh pr list --head release/next`). The title is
   `Release v<date>.<minor>.<patch>` and the body is exactly the section that
   becomes the GitHub release body: merged PRs with their links and author
   profiles, split by deployability. MINOR when anything the server executes
   changed, PATCH when only client code changed, `<new-date>.1.0` when the root
   `Version` changed; the rules and the client-only allowlist live in
   `server/scripts/release-plan.js` and are pinned by
   `server/test/release-plan.test.js`. A change confined to docs, tests or
   release tooling produces no release PR at all.
2. **Mark it ready for review, then merge it.** It is opened as a draft so the
   code-owner review request (and its notifications) waits until then.
   `.github/workflows/release-publish.yaml` tags the merge commit
   and dispatches `server-docker.yaml` and `desktop-release.yaml` on that tag —
   a tag pushed with `GITHUB_TOKEN` starts no workflows, so it dispatches
   explicitly, the same way Release Tag below does. The tag points at the
   reviewed commit, so the tagged `CHANGELOG.md` section and the computed
   `server/VERSION` are what get built.
3. Watch it: `gh run list --workflow=server-docker.yaml` /
   `gh run list --workflow=desktop-release.yaml` — the server job runs the same
   tests/build/smoke tests as every `main` push again for the tag, then publishes
   the tags above.
4. If the tag is never created (the Release Publish run failed before its push,
   or a release is needed while Actions is unavailable), fix forward: bump
   `server/VERSION` by hand and push the tag yourself (step 5). A failure _after_
   the tag exists but before the publish step is still safe to fix forward with
   `git tag -d vX.Y.Z && git push origin :refs/tags/vX.Y.Z`, fix, re-tag, re-push
   — verify via the run log, not by assumption. Once the tag has reached the
   publish step, treat it as immutable instead and cut a new release.
5. **Hand-cut tags still work.** Set `server/VERSION` yourself (the old rule:
   MINOR for a server change, PATCH for client-only, `1.0` after a sync), then:
   ```bash
   tag="v$(tr -d '.\n' < Version).$(tr -d '\n' < server/VERSION)"
   git tag -a "$tag" -m "Release $tag"
   git push origin "$tag"
   ```
   **No way to push tags from a checkout?** Run the **Release Tag** workflow
   (`.github/workflows/release-tag.yaml`) from the Actions tab on `main`: it
   computes the tag the same way, pushes it, and dispatches both release
   workflows (a `GITHUB_TOKEN` tag push alone triggers neither). It fails if the
   tag already exists. Don't also push the tag by hand.
6. The same tag push also triggers `.github/workflows/desktop-release.yaml`
   (below) — watch it the same way, `gh run list --workflow=desktop-release.yaml`.
7. **A PATCH-only release needs no server redeploy** — the operator running the
   previous MINOR's container can leave it exactly as-is; connected desktop
   clients pick up the new PATCH on their own next connect/switch (see "Desktop
   client version matching" above), and the running server swaps in the
   release's web client bundle on its next update check (see "Web client
   auto-updates" below), so browser clients catch up on their next page load
   too. Only a MINOR bump needs the container itself updated
   (`server/README.md`'s "Desktop client auto-updates").

#### Changelog and release body

`CHANGELOG.md` at the repo root is fork-only, newest first: one section per
release, split into "Requires a server redeploy" and "Client-only changes".
Entries are merged PRs (`[#N](…) by [@author](…)`), grouped from the commits
between tags — the planner asks the GitHub API which PR a commit came from, so
no Conventional Commits are needed; a commit with no PR (a direct push on
`main`) falls back to its subject and short hash. The Release Plan workflow
writes it into the release PR, and `desktop-release.yaml` uses that section as
the GitHub release body, falling back to a `git log` list only for tags cut
outside the release PR. Upstream VRCX changes are deliberately absent: this is
the fork's changelog on top of VRCX's own.

#### Web client auto-updates

`server/src/web-bundle.js` complements the desktop client's updater for the browser client the server itself serves. On the same `<major>.<minor>` PATCH rule, triggered by the existing update-check calls (the desktop client's pre-window `GET /api/update-info`, Settings → Retry, `serve` startup) plus `vrcx-server update-web-bundle`, a running server downloads the release's `VRCX-Headless-Web_<version>.tar.gz`, verifies GitHub's `sha256:` asset digest, and atomically swaps it into `<VRCX_DATA_DIR>/web-client/current` (keeping `previous` for in-flight chunk requests). `serve` resolves the served file per request, so no restart is involved; in the container the directory is on the `/data` volume, so it survives restarts, and `VRCX_WEB_BUNDLE_UPDATE=0` disables the automatic path. This is why a PATCH release can now reach browser users without a redeploy — before it existed, `src/**` UI fixes only reached browser clients when the image was rebuilt.

#### Desktop client release artifacts

The same `v*` tag that cuts a Docker release also triggers **`.github/workflows/desktop-release.yaml`**: Windows and Linux build a full x64+arm64 matrix (`build` job, 4 legs, self-signed on Windows), a fifth `build-web` job runs `pnpm run prod-web` and packs the browser bundle as `VRCX-Headless-Web_<version>.tar.gz`, and all five artifacts — `VRCX-Headless_<fork-version>_<arch>.AppImage` for Linux, `VRCX_Headless_<fork-version>_Setup_<arch> (win-<arch>).exe` for Windows, plus that web bundle — where `<fork-version>` is the same `buildServerVersion()` scheme as the Docker tag (§10's "Server/Docker versioning") — attach to a GitHub Release for that tag, **published immediately**. Windows uses a native-arm64 runner (`windows-11-arm`) rather than cross-compiling, because `node-api-dotnet`'s prebuilt native binary must match the _target_ arch, and `pnpm install`'s normal optionalDependency resolution only gets that right when it runs on a matching host. The web bundle has to be attached here rather than by `server-docker.yaml`: this repo's releases are immutable once published, and this workflow is what publishes them.

**Published immediately, not draft, as of 2026-09-06.** This repo has GitHub's "Immutable releases" setting active — once a release is _published_, its assets can never be edited or replaced — so every release through that date was created as a **draft** instead, requiring a human to check the artifacts and publish by hand from the GitHub UI. That safety net existed for the pipeline's first several releases (new cross-platform RIDs, self-signed certs, an unverified macOS build); once enough real releases passed through it without the manual check ever catching anything, per explicit user decision it was switched to immediate-publish (`.github/workflows/desktop-release.yaml`'s `publish-release` job, `gh release create` with no `--draft`). If a future signing/artifact change needs that safety net again, reintroduce `--draft` there — see git history for the exact flag. (This also happens to sidestep a GitHub Actions quirk worth knowing about: a `release: published` event created by the default `GITHUB_TOKEN` — as this `gh release create` step does — does **not** trigger other workflows watching for it, unlike a human clicking Publish in the UI. That mattered while `aur-publish.yaml` existed, gated on exactly that event; it doesn't matter now that that workflow is gone — see "No AUR package" below — but a future `release`-triggered workflow added here would need a PAT instead of `github.token`, or a `workflow_run` trigger, to actually fire.)

**Signing setup (one-time, per machine that will hold the secret):** run `build-scripts/generate-self-signed-certs.sh` locally to produce `codesign-windows.pfx` — a self-signed Windows Authenticode cert, `CN=WentTheFox, C=HU, ST=Pest, L=Budapest`, empty passphrase. Base64-encode it and set one GitHub Actions secret: `WIN_CSC_LINK`. No `WIN_CSC_KEY_PASSWORD` secret — Windows signing works correctly with that variable left unset. Self-signed means it reduces some SmartScreen friction (a real signature is present) but does **not** eliminate the "unidentified developer" warning. The `.pfx` file never gets committed — `.gitignore` blocks it by extension — and contains private key material regardless of the empty passphrase, so keep it off anywhere less trusted than the machine that generated it.

**`.NET` RIDs:** since upstream's 2026-09 consolidation there is one project, `Dotnet/VRCX-Electron.csproj`, for every OS/arch. The fork only adds `win-arm64` to its `<RuntimeIdentifiers>`. Output goes to `build/Electron/<rid>/`, which `electron-builder.config.js` packages from. Every `desktop-release.yaml` leg passes an explicit `-r <rid>`. `<DefineConstants>LINUX</DefineConstants>` is untouched. That define is the "this is an Electron build" flag (`Dotnet/Program.cs`'s `#if LINUX` around the entire `ProgramElectron` class), not an OS flag, and must stay set for every RID including Windows/macOS (§1's "Build flags are not OS flags").

**There is no macOS build (dropped 2026-11-04).** The macOS runner never got dispatched reliably on this account (a queued `build-macos` job blocked the `v20260916.8.0` release until it was cancelled), so the job was removed rather than retried. Reinstating it means re-adding a `build-macos` job (and adding it to `publish-release`'s `needs`); macOS would also have to ship unsigned, since electron-builder refuses any self-signed identity (`CSSMERR_TP_NOT_TRUSTED`) and a real fix needs a paid Apple Developer ID.

`Dotnet/AppApi/Electron/**` still has zero macOS branching regardless of signing — folder ops, VRChat autodetect/launch, and overlay remain expected-broken on macOS until someone does for it what `GameHandler.cs` already got for Windows.

#### CI install retries and download caches

Every workflow installs through one composite action, `.github/actions/install-deps`. It retries `pnpm install --frozen-lockfile` (3 attempts, 20s then 40s apart) and first restores caches for what install and packaging otherwise download from GitHub releases on every run: Electron's own binary (`~/.cache/electron`) and electron-builder's tools (`~/.cache/electron-builder`: winCodeSign, NSIS, AppImage tooling; the `AppData/Local` equivalents on Windows). Both have failed with transient HTTP 504s (`v20260916.11.0` needed three re-runs). The pnpm package store is separate and already cached by `setup-node`'s `cache: pnpm`. NuGet packages are deliberately **not** cached: a cold restore of a leg's packages takes ~7s (about 600 MiB on disk), no slower than restoring a cache of them (~10s), and the four per-leg entries were ~4.7 GiB of the repository's 10 GB cache budget. (`ci.yaml`'s and upstream's `github_actions.yml` Windows CEF jobs still cache theirs; those come from upstream, so they were left alone to avoid merge conflicts.)

Keys are `electron-<os>-<arch>-<cache-name>-<hash of pnpm-lock.yaml>`. `cache-name` is the matrix leg id in `desktop-release.yaml` (`linux-x64`, `linux-arm64`, `win-x64`, `win-arm64`), because the two Linux legs share a runner OS and arch but download different binaries, and a key can only be saved once. A changed lockfile falls back to the previous cache by prefix, so only what changed is re-downloaded.

**Timeouts.** Jobs have `timeout-minutes` (GitHub's default is 6 hours, and a hung network call during `v20260916.11.0`'s follow-up CI run sat for 10+ minutes before being cancelled by hand). Each is about 4x the slowest _successful_ run observed: desktop build legs 15 (Linux) / 25 (win-x64) / 40 (win-arm64, the slowest and most variable, up to ~14 min), publish-release 10, `client-desktop` 20, server tests 10, server image build 30. The two steps that restore and build the .NET side also have a 10 minute step timeout, since that is where the hang happened (normally 18-80s). If a leg legitimately gets slower, raise its `timeout` in the matrix in `desktop-release.yaml` rather than removing it. `ci.yaml` and upstream's `github_actions.yml` are upstream-derived and don't have them.

**Why `warm-caches.yaml` exists.** Actions caches are scoped to the ref that saved them, and a tag run can only restore caches saved on the default branch (or by itself). A release runs on a tag, so the caches it saves never help the _next_ release. `.github/workflows/warm-caches.yaml` therefore runs the real release build on `main` by calling `desktop-release.yaml` (`workflow_call`), which saves the exact keys later tag runs restore. A full build is needed, not just an install, because electron-builder fetches its tools at packaging and signing time. Nothing is published: `publish-release` requires a `refs/tags/v*` ref, and `github.ref` in a called workflow is the caller's. Artifacts from these runs are kept for one day.

It runs on pushes to `main` that touch `pnpm-lock.yaml`, `package.json`, `electron-builder.config.js`, the install action or those two workflows; every 3 days (GitHub evicts caches not accessed for 7 days, and an exact-key restore counts as an access); and on demand (`gh workflow run warm-caches.yaml`). After a dependency bump, expect a cold first release if you tag before the warm-up run on `main` has finished.

#### No AUR package

An `aur/vrcx-headless-bin/` PKGBUILD plus an `aur-publish.yaml` workflow existed briefly (built 2026-08-18–2026-08-25) to publish a `vrcx-headless-bin` package wrapping the released x64 AppImage, gated on an `AUR_SSH_PRIVATE_KEY` secret tied to a real AUR (aur.archlinux.org) account. Removed 2026-09-06 — that account was never actually registerable, so it was dead weight rather than dormant-until-someone-does-it: every `aur-publish.yaml` run through `v20260718.26.0` logged `AUR_SSH_PRIVATE_KEY is not set -- skipping publish` and exited successfully, meaning nothing was ever actually pushed to AUR despite the green checkmarks. If AUR distribution is wanted again later, git history before this commit has the working PKGBUILD/workflow to resurrect rather than rebuilding from scratch.
