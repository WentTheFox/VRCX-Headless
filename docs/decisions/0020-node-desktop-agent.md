---
status: accepted
date: 2026-12-16
decision-makers: owner
---

# Start the lightweight desktop agent as a Node process with the existing .NET stack in-process

## Context and Problem Statement

The lightweight desktop client ([design](../design/lightweight-desktop.md), [desktop agent](../architecture/desktop-agent.md)) needs a windowless process on the PC that owns the game log and the machine-local native capabilities. The design left the runtime open: a Node agent loading the existing `.NET` objects through `node-api-dotnet`, or a pure `.NET` agent that would avoid Node's resident footprint.

Which runtime starts the headless agent?

## Considered Options

- A Node agent with in-process `.NET` via `node-api-dotnet`, reusing `client-desktop/device/*`, the server list/session code and the existing `.NET` host assembly
- A pure `.NET` agent porting the device channel, outbox, sender and session pairing to C#

## Decision Outcome

Chosen option: the Node agent, for the first build. It runs the existing TypeScript device channel, outbox and sender unchanged, shares the server-list and device transports with the Electron main process, and loads the same native `.NET` objects Electron uses. The runtime stays under review: the design's open decision to revisit a pure `.NET` agent if measurement shows Node's extra resident footprint matters remains.

### Consequences

- Good, because the agent reuses the tested device protocol and outbox implementation instead of porting them, so a line stored or acknowledged the same way in both desktop shells.
- Good, because the Electron main process and agent share one `desktopDeviceAgent`, `serverHttp` and `serverList` implementation, so device names, server migration and error messages cannot drift.
- Bad, because a headless install runs Node even when no UI is open; its RSS and disk use have to be measured in Phase 0/4 before deciding whether to port the agent to `.NET`.
- Bad, because the agent still depends on the `.NET` runtime and the Electron-side `VRCX-Headless.cjs` build, so packaging must carry both runtimes for now.

## More Information

The first implementation covers Phase 1's device channel, session refresh, custom-CA handling and native loading; the loopback UI bridge and no-tab state host are still to come. See [desktop agent](../architecture/desktop-agent.md).
