# Patches: the fork's edits to upstream VRCX

`vrcx/` is upstream [VRCX](https://github.com/vrcx-team/VRCX), pinned as a submodule and never edited; `vrcx:apply` builds the fork's copy in `vrcx-patched/`, a git-ignored worktree of it. Every fork edit to one of upstream's files is a patch here: one `git format-patch` file per meaningful change, in a folder per topic, applied in [`series`](series) order by [`scripts/vrcx-patches.mts`](../scripts/vrcx-patches.mts). Fork-owned files that must sit inside upstream's tree live in [`../overlay/`](../overlay/) at the same path and are copied in.

```bash
pnpm run vrcx:apply          # vrcx-patched/ = the pin + every patch (branch fork/patched) + overlay/
pnpm run vrcx:status         # pin, patch count, whether vrcx-patched/ is up to date
pnpm run vrcx:which <path>   # the patches that touch an upstream path, e.g. src-electron/main.js
pnpm run vrcx:export         # vrcx-patched/'s commits -> patches/, overlay edits synced (either side)
pnpm run vrcx:check          # what CI runs: the pin is upstream, the queue applies, patches/ is canonical
pnpm run vrcx:bump <ref>     # move the pin (AGENTS.md §6)
```

The dev, build and test scripts refuse to run on a stale `vrcx-patched/` (`vrcx:stale`). Git hooks rebuild it after a pull, merge, rebase or branch switch; run `pnpm run vrcx:apply` yourself if the hook says it couldn't, or in a checkout without the hooks.

## What a patch says

The commit message is the record of _why_ (AGENTS.md §2, invariant 6): what changes for the user or the split, the problem it fixes (including the symptom that revealed it), and why it has to be an upstream edit rather than an alias or an overlay file. Not how the code does it: the diff shows that. Two trailers name the file:

```
Show the server's state in the status bar

<intent, as above>

Patch-Topic: split-seams
Patch-Name: status-bar-headless-and-web
```

`export` refuses commits without both trailers or without a body. Files are named after `Patch-Name`, so adding a patch renames nothing; `series` holds the order.

## Working on patches

All of it happens in `vrcx-patched/`, on `fork/patched`, with ordinary git; `export` turns the result back into files here. Commit the changed `patches/` and `overlay/` with the change that needed them.

- **Change a patch:** edit the file in `vrcx-patched/`, `git -C vrcx-patched commit --fixup=<the patch's commit>` (find it with `git -C vrcx-patched log --grep "Patch-Name: <name>"`), then `GIT_SEQUENCE_EDITOR=: git -C vrcx-patched rebase -i --autosquash <pin>` and `vrcx:export`. When a change alters what a patch is for, reword its message too.
- **Add a patch:** commit in `vrcx-patched/` with a message in the shape above, then `vrcx:export`. Pick the topic below whose line fits _why_ the edit exists, not which file it touches. If none fits, add a folder and a line here; don't let `other-features` grow. Prefer a one-line hook that imports a fork module from `overlay/` over a large inline edit (`fork-hooks`).
- **Add a fork file inside upstream's tree:** create it in `overlay/<path>` (or in `vrcx-patched/` and let `export` copy it back: `export` fails on new files in `vrcx-patched/` until they are moved to `overlay/`). It needs no patch. An overlay file may not replace an upstream file; change those with a patch.
- **Edit an overlay file:** edit it in `overlay/` or its copy in `vrcx-patched/`, not both. `apply` records what it copied in (in that worktree's git folder), so `export` copies a `vrcx-patched/` edit back to `overlay/` and an `overlay/` edit into `vrcx-patched/`, and `apply` copies an `overlay/` edit in as usual. When both sides changed, `export` and `apply` refuse and name the file: keep one edit and make the other side match it.
- **Reorder or drop:** reorder or drop the commits in `vrcx-patched/` (an interactive rebase onto the pin), then `vrcx:export`.
- **A patch no longer applies** (after a pull, or `vrcx:bump`): `vrcx:apply` stops at it and names it. Resolve the conflict in `vrcx-patched/` (the patch's message says what it is for), `git -C vrcx-patched add`, `git -C vrcx-patched am --continue`, then `vrcx:apply --resume` and `vrcx:export`. To give up: `vrcx:apply --force`.

`vrcx:apply` refuses to discard work in `vrcx-patched/` that `export` has not saved; `--force` overrides that.

`series` is merged with `union` (`.gitattributes`), because two branches that each add a patch would otherwise conflict on the same last line: a merge keeps both sides' entries, in the base order plus each side's additions, and `vrcx:check` still confirms the result is what `export` writes. The one case it does not handle is both sides reordering the same part of the list, where the merge can repeat or drop an entry instead of conflicting; `vrcx:apply` then stops on a patch that "does not apply" and `vrcx:check` fails, so fix the list by hand.

TODO (`scripts/vrcx-patches.mts`): `readSeries()` should reject a repeated entry outright, naming it, instead of leaving `git am` to report it as a patch that does not apply.

The fork's English strings live in `overlay/src/localization/fork/en.json`, laid over upstream's `en.json` at load time (`fork-hooks/fork-strings-overlay`). Add new strings there, never to upstream's `en.json`.

## Topics

- `build-and-packaging/`: Add a patch here when it changes how the app is built, packaged, versioned on disk or tested: `package.json`, `electron-builder.config.js`, `build-scripts/**`, lint and test config.
- `branding-and-versioning/`: Add a patch here when it changes the fork's name, links or the "based on VRCX" version shown in the app.
- `fork-hooks/`: Add a patch here when it is a one-line hook that loads a fork module from `overlay/` into an upstream file, in place of an inline edit.
- `split-seams/`: Add a patch here when it lets upstream's code run as the web client, the desktop client or the headless server: `interopApi.js`, `vite.config.js`, the Electron main/preload bridge, the `HEADLESS`/`WEB` gates, the status bar, the clock and cache hooks.
- `startup-and-host-os/`: Add a patch here when behaviour depends on the host OS rather than the build flag (`LINUX` means "Electron shell", AGENTS.md §1), or for startup, autostart and start-with-SteamVR.
- `windows-native-dotnet/`: Add a patch here when it makes the Electron client work natively on Windows: game launch, registry, clipboard, folders, VR overlay, system and process monitor.
- `updater/`: Add a patch here when it changes the fork's updater or self-update: `vrcxUpdater.js`, the relaunch and apply-update path, the Settings update controls, the Change Log dialog. Design: `docs/known-limitations.md`.
- `notifications/`: Add a patch here when it changes notifications, tray and in-app dots, persistent invite toasts, game-log notifications or auto-accept.
- `friends-and-users/`: Add a patch here when it changes friend sync, presence, the friend log, the sidebar, the user dialog or avatar lookups.
- `current-instance/`: Add a patch here when it changes the Current Instance page or the instance card it shares with the profile tab (drift test: `src/components/__tests__/instanceCardDrift.test.js`).
- `activity/`: Add a patch here when it changes the Activity tab's sessions, caches or counting.
- `security/`: Add a patch here when it closes a security hole in upstream's own code. Offer it upstream, and drop it at the sync after upstream takes it.
- `other-features/`: Add a patch here only when it fits no other topic.
- `upstream-test-fixes/`: Add a patch here when it only makes upstream's own tests pass at the pinned commit (no fork logic). Upstream's formatting is never fixed (AGENTS.md §2, invariant 7).
