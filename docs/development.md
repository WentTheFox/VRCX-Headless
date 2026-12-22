# Developing the fork

The short version: upstream VRCX is the `vrcx/` submodule and is never edited in place; `pnpm run vrcx:apply` builds the fork's copy of it in `vrcx-patched/`. Anything the fork changes in it is a labelled patch, and fork-owned files that have to sit inside it live in `overlay/`. Why it is built this way, and the rules that keep upstream syncs cheap: [`AGENTS.md`](../AGENTS.md) §2. The patch queue in detail: [`patches/README.md`](../patches/README.md).

## Set up

Needs Node 24.15 or newer and pnpm 11.22 or newer (`engines` in `package.json`), plus the .NET SDK if you touch the C# side.

```bash
git clone --recursive https://github.com/WentTheFox/VRCX-Headless.git   # --recursive: vrcx/ is a submodule
cd VRCX-Headless
pnpm run vrcx:apply              # builds vrcx-patched/: the pin + patches/ + overlay/
pnpm install --frozen-lockfile
```

Already cloned without `--recursive`? Run `git submodule update --init` before `vrcx:apply`.

**`vrcx-patched/` is generated from `patches/` and `overlay/`.** Git hooks rebuild it after a pull, merge, rebase or branch switch. They only rebuild one you have built once, never run `pnpm install` (do that when a branch changes dependencies), and leave it alone when it holds work `vrcx:export` hasn't saved. The dev, build and test scripts refuse to run when it is out of date (`vrcx:stale`). `pnpm run vrcx:status` shows the pin, the patch count and whether `vrcx-patched/` is current.

## Where does my change go?

Work down this list and stop at the first that fits.

| The change is…                                                                                                                 | Put it in                                                                                            | Notes                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| The headless server, the web or desktop client shims, scripts, docs, CI                                                        | the repo's own folders: `server/`, `client-web/`, `client-desktop/`, `scripts/`, `docs/`, `.github/` | Edit and commit normally.                                                    |
| Replacing a module the server or client imports                                                                                | an alias in `server/aliases.ts` or the client alias maps                                             | An alias survives upstream refactors; a patch does not.                      |
| A new file that has to live inside upstream's tree (a component, a store, a `*.fork.test.js`, a `.cs` file, an icon, a string) | `overlay/<same path as in vrcx-patched/>`                                                            | No patch needed. Fork strings go in `overlay/src/localization/fork/en.json`. |
| An edit to a file upstream ships                                                                                               | a patch                                                                                              | The last resort. Prefer a one-line hook that imports an overlay module.      |

Check what already touches an upstream file before editing it: `pnpm run vrcx:which <path>`, e.g. `src-electron/main.js`. Read those patches' messages first; they say what each edit is for.

## Editing an overlay file

Edit it in `overlay/`, or edit the copy in `vrcx-patched/` and run `pnpm run vrcx:export`, which copies it back. Either way, commit the `overlay/` change. New files created in `vrcx-patched/` are refused by `export` until they are moved to `overlay/`.

## Editing upstream code (a patch)

All of this happens inside `vrcx-patched/`, on its `fork/patched` branch, with ordinary git. `pnpm run vrcx:export` writes the result back to `patches/`.

```bash
# add a patch: edit files in vrcx-patched/, then commit there with the message shape below
git -C vrcx-patched add -A && git -C vrcx-patched commit
pnpm run vrcx:export

# change an existing patch
git -C vrcx-patched log --grep "Patch-Name: <name>"        # find its commit
git -C vrcx-patched commit --fixup=<commit>
GIT_SEQUENCE_EDITOR=: git -C vrcx-patched rebase -i --autosquash $(git rev-parse HEAD:vrcx)
pnpm run vrcx:export
```

The commit message records intent: what changes for the user or the split, the problem it fixes (including the symptom that revealed it), and why it cannot be an alias or an overlay file. Not how the code does it, because the diff shows that. It ends with two trailers, `Patch-Topic:` and `Patch-Name:`; the topics and what belongs in each are listed in `patches/README.md`. Commit the changed `patches/` together with the change.

Never commit inside `vrcx-patched/` expecting that to change the repository: the repository records only the pinned upstream commit, and the `patches/` files are the source of truth.

## Run it

```bash
pnpm run server -- serve            # the headless server (server/README.md)
pnpm run dev-web                    # the web client, with hot reload
pnpm run dev-linux                  # the Electron desktop client in dev mode
```

## Test and check

```bash
pnpm test                           # upstream's suite plus the fork's tests, in vrcx-patched/
pnpm run test:server                # the server suite
pnpm run test:integration           # starts the real server against a fake VRChat; under a minute locally; VRCX_SCENARIO_RUN=all runs every scenario
pnpm run typecheck                  # tsc over the fork's TypeScript (server/, client-*, scripts/)
pnpm run typecheck:upstream         # upstream's JSDoc types against the facades in server/src/upstream/
pnpm run lint && pnpm run format:check
node scripts/check-upstream-format.mts   # the fork's lines inside vrcx-patched/ follow upstream's formatting
node scripts/dotnet-format.mts --check   # the fork's C# files (never run a bare `dotnet format`)
dotnet test tests/dotnet/VRCX.Tests
node scripts/check-fixtures.mts     # tests/fixtures/ holds no real user ids or display names
pnpm run vrcx:check                 # the pin is upstream, every patch applies, patches/ is what export writes
node scripts/check-web-app-api.mts build/html-web   # after build-web: every AppApi call is answered or refused on purpose
node scripts/coverage.mts --base=main    # coverage floors (upstream's src/ and the fork's TypeScript), and 70% of the fork lines you add
```

Formatters never touch upstream's code, only the fork's lines in it. Lines you add to an upstream file are held to upstream's style; the files upstream ships keep theirs.

CI runs these on every pull request. A change fails `vrcx:check` if `patches/` is not exactly what `vrcx:export` produces, so always run `export` after touching `vrcx-patched/`.

### The soak

`pnpm run soak` runs the real server against the fake VRChat for three minutes, restarting it every minute, while a browser and a desktop headless client follow it, friends change state every two seconds and the browser writes a row every five. It is a script, not a test file, so no test command or CI job runs it: run it by hand after changing the sync channel, the request record or shutdown. A longer run is a flag away:

```bash
pnpm run soak -- --minutes=30 --restart-every=5 --out=soak-report.json
```

It exits non-zero on a failure and writes a JSON report (`soak-report.json` by default) with one entry per check:

- **no duplicate row**: per table (the feeds, friend log, notifications and game log), rows equal in every column but the id, with how many copies each has, and each table's row count. Any duplicate is a write that landed twice; an empty friend log means the check read the wrong tables, and fails too.
- **no client stuck**: each client's link state, epoch and last `seq` against the hub's, which must be equal within 30 s of the last restart.
- **server memory**: RSS sampled just before each restart, so from a process that has run a whole interval; the last sample must be under 20 MB above the first. Fewer than two samples fails, so a run needs at least two restarts.
- **writes reach the server**: at least one of the browser's writes succeeded.

`restarts` and `writes` (sent, and failed because the link could not confirm them) say what the run did; `error`, when present, is a failure of the run itself, such as a client that never loaded.

### Git hooks

`pnpm install` switches on local hooks (`.githooks/`, run by `scripts/git-hooks.mts`). Besides rebuilding `vrcx-patched/`, they run the same checks before CI sees the change. `pre-commit` runs only the checks your staged files call for, such as `vrcx:stale`, `format:check`, `lint`, `typecheck`, the upstream-lines format check and `vrcx:check` (a few seconds). `pre-push` repeats them, which also catches commits made with `--no-verify`, and, with `VRCX_PUSH_TESTS=1`, adds `test:server`, `pnpm test`, `test:integration` and `test:browser`, one after another, each only when the pushed paths can affect it: the server tests for any change under `server/`, `shared/`, the clients, `scripts/`, `overlay/` or `patches/`, the others for the paths their suites load. The suites take several minutes, so they are opt-in and CI runs them otherwise. `test:browser` builds the web client and needs the browsers once: `pnpm exec playwright install chromium firefox`; without them the hook says so and skips it. `VRCX_PUSH_TESTS=1 git push` runs the suites for one push. `git commit --no-verify` or `git push --no-verify` skips them once; CI still runs everything. A fresh clone without `node_modules` or `vrcx-patched/` gets a warning and skips them. `pnpm run hooks:install` sets `core.hooksPath` by hand. When CI gains a check, add it to the `CHECKS` list in `scripts/git-hooks.mts`.

## Pull requests

- Branch from `main` and open the PR against `main` (`gh repo set-default WentTheFox/VRCX-Headless` once, or `gh pr create` targets upstream).
- When you add or change a user-visible feature, add one short bullet to "What this fork adds" in the README. New features only, not bug fixes.
- A pull request that adds or upgrades a dependency with a known vulnerability of high severity or worse fails dependency review (`dependency-review.yaml`); `audit.yaml`, started by hand, runs `pnpm audit` and opens an issue for any advisory of high severity or worse.
- Don't bump versions: the Release Plan workflow derives the next release from the changed paths ([`release.md`](release.md)).

## Syncing with upstream

Move the pin and replay the patches: `pnpm run vrcx:bump <tag or origin/master>`, fix the patches that stop applying, `vrcx:export`, then work through the checklist in `AGENTS.md` §6. That is a maintainer task, and it is the reason for the rules above.
