---
status: accepted
date: 2026-12-25
decision-makers: owner
---

# Home Assistant follows the owner's presence through an integration in this repository

## Context and Problem Statement

A user wants Home Assistant to know where they are in VRChat (the world, the instance and how busy it is) and how they appear there (avatar and status). The server already follows the account's location all day, with or without a desktop attached. How does that reach Home Assistant, and where does the Home Assistant side live?

## Considered Options

- A custom integration in this repository, installed through HACS, that follows a stream from the external API
- The server posts to a Home Assistant webhook, set up with YAML on the Home Assistant side
- The integration polls the external API
- The server publishes to an MQTT broker

## Decision Outcome

Chosen option: "a custom integration that follows a stream", taken by the owner on 25 December 2026. It is set up in Home Assistant's interface with real entities and no YAML, and its code, tests and server side change together and are checked by one CI. A webhook needs the user to write the entities themselves; polling adds delay; MQTT adds a broker to run.

The presence routes are part of the external API ([`docs/external-api.md`](../external-api.md)): off unless `VRCX_API_ENABLED`, and behind their own key scope, `presence:read`.

### Consequences

- Good, because entities are unavailable while the server cannot be reached, rather than showing a stale place.
- Good, because the connection is made by Home Assistant: the server holds no Home Assistant address or secret.
- Good, because shared JSON fixtures hold the server and the integration to one shape.
- Bad, because the external API, until now free of locations, has a scope that exposes them, private instances included.
- Bad, because the repository now has a Python part with its own tooling.
- Bad, because HACS installs from a release, so a change to the integration reaches users with the next release of the app.

## Later steps, not decided here

- **World switches:** the world writes a game-log line, the desktop forwards it over the device channel, and the server or the integration maps it to a fixed list of actions.
- **Room values in the world:** the world fetches a URL from the server, answered only while the account is in it.
