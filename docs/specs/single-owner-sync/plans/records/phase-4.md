# Phase 4 record: releases A and B

[Plan](../phase-4-device-channel.md) · [Tests](../../09-tests.md) · [Delivery plan](../../10-delivery-plan.md)

The record of phase 4's acceptance (P4-13). Written on 10 December 2026 on `feat/device-release-b`, which holds P4-09 to P4-12 and the change that saves each device line's place in the stream as soon as the line is stored, before the next line runs. No release candidate is tagged yet, so everything that needs the tagged 4A and 4B builds, a real desktop or the owner's play is listed below as an owner check, not done. **Not reviewed by the owner yet.**

## 1. Status

| Item                                                                                                        | State                                                           |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Release A dry run: sessions, checklist coverage, differences                                                | Owner check: the dry run's notes are not in the repository (§2) |
| Release B automated acceptance (S7 to S10, S17, S18, S23, S24, S30 to S32, S33, idempotent-ingest property) | Run on this branch (§3)                                         |
| 40-player instance: at most one upstream request per unknown player                                         | Measured with the fake (§4)                                     |
| Release B manual checks of 09 §7                                                                            | Owner check (§5)                                                |
| S28 against the tagged 4A and 4B images and desktop builds                                                  | Owner check (§6)                                                |

## 2. Release A dry run

To be filled in from the owner's dry-run notes: the sessions played (dates, length, how many lines each), which checklist items each covered, and every difference the comparator reported with its explanation (a `serverOnly` line from a desktop write that failed while the server was down is today's G1 loss, risk 3). The server keeps no lookup counts, so R12's lookups are not read from the dry run: §4 measures them against the fake VRChat.

| Session | Date | Lines | Checklist items covered | Differences | Explained by |
| ------- | ---- | ----- | ----------------------- | ----------- | ------------ |
|         |      |       |                         |             |              |

## 3. Release B automated acceptance

Run on this branch, one suite at a time with `--maxWorkers=2`; the results are in the pull request. The scenarios run in `pnpm run test:integration` with `VRCX_SCENARIO_RUN=all`.

The idempotent-ingest property (`server/test/ingest/idempotent.property.test.ts`) opens the database once per server process and interrupts the second process on a random event, a line or a game started or stopped, at one of four points: at its first write, at the save of the stream's `lastN` and cursor, once that save is stored, or with its first write failing once. Killed before the save, the event runs again and only its first attempt may repeat (for a game started or stopped, all of it or nothing); killed after the save, nothing repeats. The fixed seeds reach every point on lines and on state events. Interrupting inside a game start or stop showed that the seat saved the session as open or closed before its game flow ran, so a restart in between lost the flow; the seat no longer saves on its own. Side effects of a line that runs again are listed in `docs/known-limitations.md`.

## 4. The 40-player instance

`server/test/ingest/lookups.integration.test.ts` runs the real server against the fake VRChat: a desktop with its game running sends a world join, forty players the server has never seen joining a second apart, then a second world change with all of them still listed, and the fake's request log is read.

Measured on 10 December 2026 with the default budget (30 a minute):

- 30 lookups in all: the user and public profile of 15 players, each asked for once;
- no request repeated, for any player or kind, the second world change's look-up of every uncached player included;
- the other 25 players were not looked up within the minute: the budget refused them, and upstream looks a player up again at their next join or world change.

So the acceptance item holds as at most one request per unknown player and kind. Upstream asks for two kinds per player (`users/{id}` and `profile/{id}`), so a player costs up to two requests; the item's "one request" is read here as one of each.

## 5. Release B manual checks (09 §7)

Owner checks, on the release candidate with a real desktop and VRChat. Record each with the date, the build and what was seen.

| Check                                                                                                                | Result |
| -------------------------------------------------------------------------------------------------------------------- | ------ |
| Auto Change Status changes the account's status when the instance empties and fills                                  |        |
| Discord shows the game-log location                                                                                  |        |
| An overlay alert appears once with the overlay setting on "Always"                                                   |        |
| On a PC without VRChat installed, a connected desktop takes no automatic settings backup; the last-backup date stays |        |

## 6. S28

Owner check, run once against the tagged 4A and 4B images and desktop builds, following the release-candidate checklist in [`docs/release.md`](../../../../release.md) ("Release-candidate checks"). Record:

| Step                                                                                 | Result |
| ------------------------------------------------------------------------------------ | ------ |
| Copy of the database taken before the rollback                                       |        |
| 4B → 4A: game-log table counts and duplicate-key query against the copy              |        |
| 4A server ignored the session flag stored under 4B at boot (its log line)            |        |
| 4A desktop discarded 4B's unknown stream and replayed from the server's cursor       |        |
| 4A → 4B: game-log table counts and duplicate-key query again                         |        |
| 4B desktop carried its `state` events and crash lines into a new stream on `restart` |        |
