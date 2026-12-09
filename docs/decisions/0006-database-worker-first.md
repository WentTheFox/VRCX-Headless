---
status: accepted
date: 2026-12-08
decision-makers: owner
---

# The database worker is built first

## Context and Problem Statement

Large reads stall the server, because `node:sqlite` runs on the event loop. Should the database worker come before the sync channel and the commit gate? ([07](../specs/single-owner-sync/07-database-worker.md), decision D10 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Build the worker first.
- Build it after the sync channel.

## Decision Outcome

Chosen option: first, as phase 1 ([10 §1](../specs/single-owner-sync/10-delivery-plan.md)), because it removes the stalls, and it makes a reply wait until its data is stored, which the later phases build on.

### Consequences

- Good, because users see the stalls go early, and later phases build on a responsive server.
- Bad, because the sync fixes users ask for come one phase later.
