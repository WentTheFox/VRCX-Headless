---
status: accepted
date: 2026-12-10
decision-makers: owner
---

# The server keeps the temporary auto-accept list, across restarts, for a configurable number of hours

## Context and Problem Statement

Only the server answers invite requests, so it must hold the temporary auto-accept list that decides which ones it accepts. Upstream keeps the list per app and it ends with the app; a server can run for weeks. How long does the list last, and where is it kept? This is decision D4 ([10 §8](../specs/single-owner-sync/10-delivery-plan.md#8-decisions), [05 §7.4](../specs/single-owner-sync/05-commit-gate.md#74-the-temporary-auto-accept-list)).

## Considered Options

- Kept across server restarts, switching itself off a fixed 12 hours after it was turned on (the recommendation)
- Kept across server restarts, switching itself off a configurable number of hours after it was turned on
- Kept in memory, ending at a server restart

## Decision Outcome

Chosen option: "a configurable number of hours", taken by the owner on 10 December 2026. It keeps the recommendation's safety (a forgotten list still switches itself off) and lets the user pick a length that fits a session.

The list lives in a server-only config key, `VRCXHeadless_TempAutoAccept` (`{enabled, userIds, enabledAt}`). The time is a shared setting, `VRCXHeadless_tempAutoAcceptHours`: 12 hours by default, from 1 to 72, with no "never", shown in the Auto Change Status dialog beside the list. Clients read and change the list through the `tempAutoAccept` RPC target and update on `changed: tempAutoAccept`.

### Consequences

- Good, because the list keeps working with every app closed, and survives a redeploy.
- Good, because the list cannot stay on indefinitely: the server checks its end before every answer and every automatic reply, and at least once a minute.
- Bad, because a list that was on in an app before the upgrade starts empty on the server and must be turned on again.
- Bad, because a desktop in local mode keeps upstream's per-app list, so the two modes behave differently.
