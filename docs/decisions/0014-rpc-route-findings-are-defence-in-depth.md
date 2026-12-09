---
status: accepted
date: 2026-12-09
decision-makers: owner
---

# The RPC routes found in review are low severity, fixed in dependency order

## Context and Problem Statement

Reviews two and three found RPC routes through which a client could read or change what it should not. How severe are they, and does that change when they are fixed? ([13 §1](../specs/single-owner-sync/13-access-control.md), [11 §11](../specs/single-owner-sync/11-review.md), decision D15 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- High severity: fix them ahead of everything else.
- Low severity, defence in depth: fix them in phase 0, in dependency order.

## Decision Outcome

Chosen option: low, defence in depth, because every RPC caller is the authenticated owner, the session cookie is `SameSite=Strict`, and the routes matter only if something runs script in a client. They stay in phase 0, ordered by dependency, not urgency.

### Consequences

- Good, because the fixes land in an order that builds each on the last.
- Bad, because a client compromised by injected script can use a route until its fix lands.
