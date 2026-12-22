# Contributing to VRCX-Headless

Thank you for your interest in contributing! This is a fork of [VRCX](https://github.com/vrcx-team/VRCX) that splits it into a headless server and a client. Upstream's own contribution rules (for example, that UI pull requests are usually declined) apply to upstream, not to this repository.

## Before you start

- **Large changes: open an issue first.** New features, refactors and anything architectural are easier to land once the approach has been discussed.
- **Small fixes are welcome** and can go straight to a pull request.
- **Bugs that also exist in upstream VRCX** are best reported there, unless the fork makes them worse. The fork's own behaviour (the server, the web client, the desktop client's server connection, the updater) belongs here.

## How the repository is organised

Upstream is pinned unmodified as the `vrcx/` submodule. The fork's edits to upstream's files are labelled patches in `patches/`, and fork-owned files that have to sit inside upstream's tree live in `overlay/`. So **clone with `--recursive`**, and run `pnpm run vrcx:apply` once; git hooks keep the built copy current after that.

Everything you need is in [`docs/development.md`](../docs/development.md): setup, where a change goes (most changes need no patch), how to write a patch, and the checks CI runs. The design rules behind it are in [`AGENTS.md`](../AGENTS.md).

## Submitting a pull request

1. Fork the repository and branch from `main`.
2. Make your change and run the checks listed in `docs/development.md` locally.
3. Open a pull request against `main` with a description of what you changed and why. If you edited `vrcx-patched/`, run `pnpm run vrcx:export` and commit the resulting `patches/` and `overlay/` changes; CI fails if they are not canonical.
