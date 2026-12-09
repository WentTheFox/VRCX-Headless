---
status: accepted
date: 2026-12-09
decision-makers: owner
---

# The spec folder is committed once the agent replay is fixed

## Context and Problem Statement

The spec described a fault in the agent channel: every forwarded native call was replayed to a newly attached desktop, including one-shot calls ([01 §5](../specs/single-owner-sync/01-problems.md)). When should the spec folder be committed to the repository? (decision D11 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Commit it at once.
- Commit it when the agent replay is fixed or removed, or with the section describing it taken out ([01 §5](../specs/single-owner-sync/01-problems.md)).

## Decision Outcome

Chosen option: commit it when the replay is fixed. The replay was fixed on 9 December 2026 (5e8101a9), so the condition is met and the folder is committed.

### Consequences

- Good, because the committed spec does not describe an open fault in the code it sits beside.
