---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# One copy of each shared package, checked in the developer install and the image

## Context and Problem Statement

The server runs upstream's stores against its own code. If the two get different copies of `vue`, `pinia` or another package they share, the server has two reactivity systems or two store registries, and nothing fails loudly: a store set up through one copy is invisible to code holding the other. The developer install (pnpm's store, linked) and the image (`pnpm install --config.node-linker=hoisted` in `server/Dockerfile`) lay packages out differently. Do both give one copy of each shared package? (The question is set in the spec's [tests](../specs/single-owner-sync/09-tests.md) and left open in its [structure and tooling](../specs/single-owner-sync/08-structure-and-tooling.md).)

## Method

A test-only preload, `server/test/harness/module-recorder.mts`, records every module resolution of a `serve` boot (after the alias hook) to a file. `server/test/harness/one-copy.ts` maps each loaded file to its package directory, following links, and applies two rules:

1. each of `vue`, `pinia`, `@vue/reactivity`, `@vue/runtime-core`, `@vue/runtime-dom`, `vue-router`, `vue-i18n` and `@tanstack/vue-query`, and every package that the server's or upstream's own code imports, is loaded from one directory;
2. no package is loaded from two directories holding the same version.

A dependency's own dependency at two versions is allowed: no module outside that dependency holds its state.

## Measured

- **Developer install** (`server/test/boot.integration.test.ts`, a `serve` boot logged in to the fake VRChat): 1,546 resolutions, 27 packages. Every package in the first rule had one copy: the eight above plus `dayjs`, `tough-cookie` and `ws`. Two transitive packages were loaded at two versions, which is allowed: `@vue/devtools-api` (6.6.4 for `vue-i18n`, 8.2.1 for `pinia` and `vue-router`) and `nostics` (1.2.0 for `pinia`, 1.3.0 for `vue-router`). Nothing was loaded twice at one version.
- **Image install**, reproduced locally with the Dockerfile's own install command (`pnpm install --prod --frozen-lockfile --filter ./server --config.node-linker=hoisted`) and its `/app` layout, on Windows rather than Alpine. A `serve` boot with no VRChat session made 1,551 resolutions over 27 packages. The first rule held. One package broke the second: `@vue/devtools-api` 6.6.4 is hoisted for `vue-i18n`, and `pinia` and `vue-router` each get their own nested copy of 8.2.1. That package only talks to the browser's Vue devtools, which the server never has.
- **The built image**: not measured here, as Docker is not available on the machine that wrote this record. `server-docker.yaml`'s "Smoke-test the web client" step boots the image with the recorder and runs `node server/test/harness/one-copy.ts` on the record, and fails the image build if the first rule fails.

## Considered Options

- Hold both installs to both rules.
- Hold both to the first rule, and the developer install to the second as well. The image check reports a same-version duplicate but does not fail on it.
- Add a lockfile comparison step to the image build.

## Decision Outcome

Not taken yet: the owner decides it once the image step has run. Proposed: the first rule everywhere, and the second for the developer install only, because the shared packages have one copy in both installs. The one duplicate the hoisted layout makes is a devtools bridge that holds no server state. A lockfile comparison step was the fallback in case the shared packages had two copies, and they do not, so it is not added.

### Consequences

- Good, because a second copy of a shared package, or of any package the server's or upstream's code imports, fails `pnpm run test:integration test/boot.integration` locally and the image build in CI.
- Good, because the image check prints any same-version duplicate, so a new one shows up in the build log.
- Bad, because the image check does not fail on a duplicate of a dependency's own dependency. If that package ever held state the server relies on, it would have to join the first rule's list.
- Unverified: the image step has not run yet. Its first CI run confirms or corrects the image figures above.
