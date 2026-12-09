---
status: accepted
date: 2026-12-08
decision-makers: owner
---

# A client away for more than a minute catches up quietly

## Context and Problem Statement

A client that reconnects after a gap runs upstream's catch-up and raises an alert for each event it missed. After a gap of more than a minute, should it catch up quietly or replay those alerts? ([04 §4](../specs/single-owner-sync/04-sync-channel.md), decision D5 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Replay the alerts for what was missed.
- Catch up quietly.

## Decision Outcome

Chosen option: catch up quietly, because the Feed and the Game Log already show everything that happened.

### Consequences

- Good, because a client that was away no longer raises a burst of alerts for old events.
- Bad, because an alert raised only during the gap is not shown later; the event is still in the Feed or Game Log.
