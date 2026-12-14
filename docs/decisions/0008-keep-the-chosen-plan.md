---
status: accepted
date: 2026-12-09
decision-makers: owner
---

# The chosen plan is kept over the smaller one

## Context and Problem Statement

The second review proposed a smaller plan of about 5 to 7 weeks: gate only the feed, friend-log and notification writes; keep the desktop as the game-log writer, replaying from its own log after a failed write; send game state over the agent channel. Should it replace the chosen plan? ([the architecture overview](../architecture/README.md), decision D12 in the spec's delivery plan)

## Considered Options

- The smaller plan.
- The chosen plan.

## Decision Outcome

Chosen option: the chosen plan, because the smaller one leaves the desktop a second writer of the database and leaves a user's write without a reliable outcome, two of the faults the spec exists to remove ([the architecture overview](../architecture/README.md)).

The smaller plan's step 2, replay from the desktop's log after a failed write, is the fallback. Its trigger is spike SP4 (the spec's delivery plan, item 0.13): if offline replay of recorded game logs shows the server cannot reproduce the desktop's game-log rows, the fallback is taken and this record is superseded.

### Consequences

- Good, because one writer and exactly-once user writes remain the goal.
- Bad, because it is the longer plan, and its game-log half rests on SP4's answer.
