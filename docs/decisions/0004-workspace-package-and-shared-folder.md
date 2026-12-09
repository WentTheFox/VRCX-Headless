---
status: accepted
date: 2026-12-08
decision-makers: owner
---

# `server` is a workspace package, and a `shared/` folder holds code both sides use

## Context and Problem Statement

The sync channel's message schemas are used by the server and by both clients. Should `server` become a workspace package and a `shared/` folder be added? ([08 §2](../specs/single-owner-sync/08-structure-and-tooling.md), decision D7 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Keep one package and copy shared code into each side.
- Make `server` a workspace package and add `shared/`.

## Decision Outcome

Chosen option: a workspace package and `shared/`, because it keeps one copy of each shared module and touches no upstream file ([10 §6.1](../specs/single-owner-sync/10-delivery-plan.md)). The workspace package is done on `main`; `shared/` is added with the sync channel, and the check that each shared package exists once comes first.

### Consequences

- Good, because porting from upstream stays cheap: nothing under `vrcx/` changes.
- Bad, because a package installed twice would give two copies of a module; the one-copy check guards it.
