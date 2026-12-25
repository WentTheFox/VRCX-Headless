---
status: accepted
date: 2026-12-25
decision-makers: owner
---

# The external API may change the account's status, and nothing else

## Context and Problem Statement

The Home Assistant integration ([0020](0020-home-assistant-presence.md)) shows the account's status and status text, and the owner wants to change them from there. The [external API](../external-api.md) had been read-only. How does a change get in?

## Considered Options

- A route on the external API, behind its own write scope
- Give the integration access to the server's main API

## Decision Outcome

Chosen option: "a route with its own write scope", taken by the owner on 25 December 2026. A key without `status:write` stays read-only, and the main API, which can do anything the app can, stays out of an API key's reach.

### Consequences

- Good, because a leaked key can at most change the status and status text, and only if it was granted that.
- Good, because the server passes on at most 10 changes a minute, so a looping automation cannot burn the account's limit at VRChat.
- Bad, because the external API, the public listener included, can now change something at VRChat.
