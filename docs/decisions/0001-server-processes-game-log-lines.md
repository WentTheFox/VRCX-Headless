---
status: accepted
date: 2026-12-08
decision-makers: owner
---

# The server processes game-log lines itself

## Context and Problem Statement

Today the desktop client turns VRChat's game log into database rows and writes them through the server. A failed write loses the row, what is stored depends on the desktop's build and cache, and the server never sees the game state it needs for features such as Auto Change Status. Should the server process the lines itself, or should the desktop keep writing rows through a retry queue? ([02 §7](../specs/single-owner-sync/02-model.md), decision D1 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- The desktop keeps writing rows, through a retry queue.
- The server processes the row-producing lines alone and sends the desktop its game state.
- The desktop sends lines; the server and the desktop both run upstream's game-log flow, and only the server commits rows.

## Decision Outcome

Chosen option: the desktop sends lines and the server processes them, because only then can every row be rebuilt from the log after a failure, and the server gets the game state it needs.

### Consequences

- Good, because the server is the one writer of game-log rows, and the line format is stabler than the database methods a queue would hold.
- Bad, because both processes run the same flow on the same lines, and the server must track a game session ([06 §5](../specs/single-owner-sync/06-device-channel.md)).
