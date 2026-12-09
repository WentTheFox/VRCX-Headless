---
status: overtaken by 3aaee292
date: 2026-12-09
decision-makers: owner
---

# TypeScript for new fork modules

## Context and Problem Statement

The spec's new modules (the database worker, the sync channel, the shared protocol) are large. Should they be TypeScript? ([08 §4](../specs/single-owner-sync/08-structure-and-tooling.md), decision D6 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- JavaScript, as the fork's code was then.
- TypeScript with erasable syntax only, so Node runs it by type stripping and nothing is emitted.

## Decision Outcome

Chosen option: TypeScript with erasable syntax only. Taken on 8 December 2026, then overtaken: commit 3aaee292 on `main` made all of the fork's own code TypeScript, so new modules simply follow that rule (AGENTS.md §1, "Language").

### Consequences

- Good, because no build step is added and upstream's files are not touched.
- Two checks remain to be built: the upstream-facade signature check in its own project, and a strict project for the shared protocol.
