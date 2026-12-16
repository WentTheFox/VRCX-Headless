---
status: accepted
date: 2026-12-16
decision-makers: owner
---

# Serve the desktop renderer through a loopback bridge and run a no-tab state host

## Context and Problem Statement

The lightweight desktop agent ([design](../design/lightweight-desktop.md), [desktop agent](../architecture/desktop-agent.md)) has no Electron window. The existing `PLATFORM=linux` desktop renderer expects Electron's preload globals, and desktop-only outputs (VR overlay state feed, Discord presence, automatic settings backup, notifications) run in the renderer's Pinia store graph. The design left two things open: how the browser UI reaches the agent without exposing the server bearer token or adding CORS/TLS exceptions, and how those outputs run when no UI tab is open.

## Considered Options

- A loopback HTTP/WebSocket bridge serving the desktop renderer and setup page, injecting a preload-equivalent script; plus a separate Node state-host process running upstream's real store graph over the same bridge
- A remote-server web client origin talking to an agent daemon via localhost HTTP (blocked by mixed-content/Local Network Access rules and custom CA trust in browsers)
- Reimplementing overlay/Discord/backup payloads in `.NET` or the agent rather than running the store graph (couples the fork to more upstream store logic, while the store graph already runs headlessly elsewhere)

## Decision Outcome

Chosen option: the loopback bridge and the Node state host. The bridge binds `127.0.0.1`, exchanges a per-run token for an `HttpOnly`/`SameSite=Strict` cookie, checks `Host`, `Origin` and WebSocket origin, and keeps the server bearer token in the agent. It serves the existing renderer bundle with the injected preload-equivalent `window.interopApi`, `window.electron` and `window.vrcxDesktopAgent`. The state host runs upstream's store graph in a child Node process with the same alias/resolve-hook technique as the server and test harness, connected to the agent only over the authenticated bridge. The lightweight build is headless-server-only for now; local mode stays in the Electron client.

### Consequences

- Good, because the UI is the existing desktop bundle and `client-desktop/shims/**` needed only small hosted-agent checks, not a new shell or build mode.
- Good, because the browser never handles a server token or talks to the server origin; a self-signed server CA is needed only by the agent.
- Good, because the state host reuses the tested store graph for overlay, Discord, backup and notifications, and can run with no tab open; a tab suppresses duplicate side effects.
- Good, because `vrcx://` deep links and repeat launches forward through the single-instance control record instead of starting a second agent.
- Bad, because the agent runs two Node processes (agent and state host) and still depends on Node and `.NET`; measurements decide if a pure `.NET` host is worth it later.
- Bad, because in-page toasts and dialogs need an open page; headless alerts use native desktop notifications and logged toasts.
- Bad, because there is no local mode in the lightweight build: Electron remains shipped alongside it for local mode and parity verification.

## More Information

See [desktop agent](../architecture/desktop-agent.md) and the [lightweight desktop design](../design/lightweight-desktop.md). Tests: `server/test/client-desktop/agent-bridge.test.ts`, `server/test/client-desktop/state-host.integration.test.ts`.
