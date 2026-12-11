---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# The resync's desktop form keeps a running game's instance state; no page reload is needed

## Context and Problem Statement

A client that has missed part of the sync stream rebuilds its state with the resync procedure ([sync channel](../architecture/sync-channel.md#resync)). That procedure drives upstream state in a way upstream itself does only at login. The **desktop form** is meant for a desktop whose game is running: it reloads friends with `watchState.isFriendsLoaded` left `true`, so that `tryLoadPlayerList` never replaces the instance state the desktop built from its own log. The **full form** is used everywhere else and runs `runInitFriendsListFlow` with `AppDebug.dontLogMeOut` set.

Is the procedure safe on a session that has been running for hours, including on a desktop mid-game? It passes if, after the desktop form, the desktop's player list, `photonLobby` and each player's `lastAvatar` are unchanged, and neither form logs a client out. If it fails, the fallback is to reload the page on resync, as a full sign-in (the resync spike, in the spec's testing plan).

## Considered Options

- Resync in place: the desktop form on a desktop whose game is running, and the full form everywhere else
- Reload the page on resync, as a full sign-in (the fallback)

## Decision Outcome

Provisionally chosen: "resync in place". In every run, the desktop form left the instance state exactly as it was and no client was logged out. The full form, run as a control on the same desktop, replaced the player list, so the desktop form is needed, as [sync channel → Resync](../architecture/sync-channel.md#resync) says.

The outcome rests on the four two-minute runs below and stays provisional. The owner has deferred two checks to the final verification pass, after the phase's work is built:

1. A recorded session of at least three hours, using the same prototype with three resyncs during the session and one at the end. A run was started and then stopped when the checks were deferred, so it produced no result.
2. The hand check the spike names, which needs the owner's real VRChat account: a real desktop in a real instance of eight or more players, with the prototype's resync pasted into its console.

If either check fails, the fallback applies, and the resync work in phase 2 changes to reload the page.

### Consequences

- Good, because a resync costs a friends reload, not a sign-in, and the desktop's in-game state survives it.
- Bad, because the desktop form must keep its own list of the login flow's later steps and loaders. When upstream changes them, the list can drift. The phase 2 contract test for login-time loaders is what catches this.

## More Information

### Method

The prototype was a throwaway test, not merged. It ran on the headless-client harness (fake VRChat, the real `serve`, and headless web and desktop clients running upstream's store graph), on branch `spike/resync-on-long-session`, stacked on `feat/test-harness` at 973d28eb, with upstream pinned at 3db59411 plus the fork's patches, on Node 24.21.0 and Windows 11. It added a test-only `eval` request to the headless client, standing in for the developer console. It ran steps 3 to 6 of the resync ([sync channel → Resync](../architecture/sync-channel.md#resync)) by hand, against today's `/api/stream`:

- **Desktop form:** `getCurrentUser`, then `friendStore.refreshFriends()` with the flag left `true`, then `syncFriendSearchIndex` for each friend, `tryApplyFriendOrder`, `getAllUserStats` and the body of `seedFriendOnlineSince`. Then the loaders the resync calls ([sync channel → Resync](../architecture/sync-channel.md#resync), "Login-time loaders"): `initFavorites`, `initUserGroups`, `runRefreshPlayerModerationsFlow`, `getInstanceJoinHistory`, `getAvatarHistory`, memos and notes, the online-friend counter, `loadSharedFeed`, and the group-instances fetch.
- **Full form:** `getCurrentUser`, then `runInitFriendsListFlow` with `AppDebug.dontLogMeOut` set and restored afterwards, then the "call" loaders.

The desktop client ran with a fake game: `IsGameRunning` returned true, and its update loop read log lines from a queue. The session went as follows:

- The account entered an instance with 10 other players (4 friends and 6 strangers). Each player had a photon id and an avatar.
- The world hopped every quarter of the session, with 3 friends following and 6 new strangers each time.
- Every 2 seconds there was an avatar change. Every 14 seconds a stranger left and rejoined.
- Pipeline frames moved friends who were elsewhere, and took them offline and online.
- Before each resync, two friends changed state on the fake VRChat with no frame sent, which made a real sync gap.
- Alerts were turned on for every friend going online or offline, so that a resync's derived entries would reach the alert sinks. The alerts were recorded, not muted, so that the record shows what the mute hook must cover.

### Results (four two-minute sessions; the three-hour run is deferred)

| Check                                                                                                                         | Result                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Desktop form, mid-game, 4 resyncs (in the last run: 2 during the session, 1 at the end, 1 with a player joining while it ran) | Player list (10 players: ids, names, join times, `lastAvatar`), friend list, `photonLobby` (10 to 12 entries), `photonLobbyCurrent`, the per-player avatar map and the current instance were all unchanged. The client converged on the gap: the online-friend count moved by 2 each time. `isFriendsLoaded` stayed `true`. No step failed. Each resync took 45 to 120 ms against the fake. |
| A join while the desktop form ran                                                                                             | It was applied: the player list gained exactly that player, and `photonLobby` gained one entry.                                                                                                                                                                                                                                                                                             |
| Full form on the same desktop mid-game (control)                                                                              | The player list was replaced from the database: 10 players became 5 in one run and 11 became 10 in another. Players and friends in the instance were lost, and join times were rebuilt. Part of the loss in these runs comes from the fake's join rows sharing the location row's millisecond; in a real game they would be seconds apart. `photonLobby` was unchanged.                     |
| Full form in the browser                                                                                                      | It stayed signed in, `isFriendsLoaded` returned to `true`, and nothing was shown.                                                                                                                                                                                                                                                                                                           |
| Full form in the browser, with the friends request failing                                                                    | It stayed signed in, and `isFriendsLoaded` stayed `false`, which is how the link detects a failure. No logout request reached VRChat. Five `500` error toasts came from the request layer.                                                                                                                                                                                                  |
| Logouts                                                                                                                       | None in any run (`PUT /logout` was never requested).                                                                                                                                                                                                                                                                                                                                        |
| Alerts during a resync                                                                                                        | The first gap that brought friends online produced 4 overlay alerts (XSOverlay and OVR Toolkit, one per friend). A gap that took friends offline produced none. A repeat within a minute produced none, because of `playNoty`'s once-a-minute de-duplication. These are what the resync's mute ([sync channel → Resync](../architecture/sync-channel.md#resync)) must stop.                 |

### Findings for the phase 2 work

1. **`lastAvatar` is always `''` in upstream.** Both `addGameLogEntry` and `tryLoadPlayerList` set it to the empty string, and nothing else writes it, so on its own it proves nothing. A player's avatar is kept in `gameLogStore.state.lastLocationAvatarList` and `photonStore.photonLobbyAvatars`. The resync's tests and the hand checklist should compare those maps.
2. **`seedFriendOnlineSince` is not exported** from `friendSyncCoordinator.js` (it is a fork patch). The desktop form needs to call it, so the resync work must export it through that patch, or move it into an overlay module.
3. **The request layer's error toasts are not alert sinks.** A failed full-form resync showed five `500` toasts, and step 4's mute does not cover them. Retries with back-off would repeat them, so the retry policy should decide whether they are shown.
4. **The full form's photon state survived** in the control, because `tryLoadPlayerList` does not touch `photonLobby`. What the full form does lose on a desktop is the player list and the photon-id lines that arrive while the flag is `false`. This agrees with [sync channel → Resync](../architecture/sync-channel.md#resync), which keeps the desktop form for a running game.
5. **A file-URL import in the developer console bypasses the client's aliases.** Importing `services/database/index.js` by URL loaded upstream's local-mode module (`SQLite is not defined`). The hand check must reach the database through the alias target, `client-desktop/shims/database-dispatch.ts`.
