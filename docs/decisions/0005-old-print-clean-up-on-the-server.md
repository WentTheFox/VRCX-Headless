---
status: accepted
date: 2026-12-09
decision-makers: owner
---

# The old-print clean-up runs on the server only

## Context and Problem Statement

Upstream deletes old prints when it logs in and when a print's `created` frame arrives. With several clients and the server all running it, the deletion runs more than once. Where should it run? ([05 §7.3](../specs/single-owner-sync/05-commit-gate.md), decision D9 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Every client, as today.
- The server only.

## Decision Outcome

Chosen option: the server only, on both its login path and the print `created` path. A client still refreshes its print table and favourites, and the "Old print automatically deleted" toast is relayed to clients as a notice.

### Consequences

- Good, because each old print is deleted once, by the one writer.
- Bad, because the toast depends on the relay reaching the client.
