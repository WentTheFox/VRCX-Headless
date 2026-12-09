---
status: accepted
date: 2026-12-09
decision-makers: owner
---

# Bound parameters for the `db` target's value sites

## Context and Problem Statement

Several upstream database methods build SQL text from their arguments, and a client can call them over RPC, so a signed-in client could inject SQL. Should the value sites become bound parameters, or should the RPC side only validate the arguments? ([13 §4.4](../specs/single-owner-sync/13-access-control.md), decision D14 in [10 §8](../specs/single-owner-sync/10-delivery-plan.md))

## Considered Options

- Validation on the RPC side only.
- Bound parameters, in an upstream patch, with the RPC-side checks as a second layer.

## Decision Outcome

Chosen option: bound parameters, in `patches/security/parameterise-user-queries.patch`, offered upstream. The RPC-side type checks stay as a second layer, and the table prefix, which cannot be bound, is guarded on the RPC side ([10 §6.1](../specs/single-owner-sync/10-delivery-plan.md)).

### Consequences

- Good, because no argument reaches SQL text except the guarded table prefix, whatever the caller.
- Bad, because it adds a patch to upstream's database layer until upstream takes it.
