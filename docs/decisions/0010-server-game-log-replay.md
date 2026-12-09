---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# Let the server write the game-log rows from the desktop's log lines, pending a run on the owner's database

## Context and Problem Statement

In the chosen plan the desktop forwards VRChat log lines and the server writes the game-log rows by running upstream's `addGameLogEntry` itself ([06 §4](../specs/single-owner-sync/06-device-channel.md)). That only works if the server, given the same lines, writes the rows the desktop wrote. If it cannot, D12's fallback applies ([10 §8](../specs/single-owner-sync/10-delivery-plan.md)), and the answer is due before phase 1 starts.

Does upstream's `addGameLogEntry`, run on the server, produce the same game-log rows as the desktop wrote for the same lines? It passes if the rows are equal for recorded sessions with world changes, videos and a game exit, with the extra "left" rows from closing past sessions ([06 §5.7](../specs/single-owner-sync/06-device-channel.md)) counted apart.

## Considered Options

- The server processes the lines (the chosen plan)
- The same, with fewer line types processed on the server
- D12's fallback

## Decision Outcome

Not taken yet: **provisional pass**. The replay tool is built and runs end to end, and on the synthetic fixtures every row the server wrote is the row upstream's rules give a desktop that watched the play live, except at the points below, which are explained and expected. It has not yet been run on the owner's database, which is the only real reference: the rows a desktop actually wrote. That run decides it (see "To run on the owner's database").

Expected differences, each explained, so none of them fails the spike by itself:

- **Session ends.** When the game exits with no line that closes the instance first, the desktop writes the last "left" rows, and the last location's time, when it notices the process has gone; the replay writes them at the line that ended the session (the `vrc-quit` line, or a crashed file's last line). The rows are the same players with a few seconds to minutes between them: `leftAtCloseMoved` for the "left" rows, `locationTimeAtClose` for the location's `time`. A desktop row is paired only if every other column is equal, its stay is longer by exactly the delay, and it is at or after the replay's close and within five minutes of it: one before the close came from a log line, so it stays `missing` and the replay's row `extra`, and a dropped `player-left` line cannot hide. After a crash the gap is the time between VRChat's last line and the crash.
- **Past sessions the desktop never closed** (it was not running when the game exited): the replay writes the "left" rows the desktop never did, `extraLeftAtClose`. These are the extra rows the spec expects. A close row is called that only when the desktop wrote no "left" row for that instance from the close to the window's end; if the desktop closed the session too, a close row it has no match for (someone who had already left, say) is `extra`.
- **World joins from the API path** (the desktop writes a location row from a VRChat event while the owner plays elsewhere) have no log line behind them: `apiLocation`.
- **Offline lookups.** The replay runs against a fake VRChat that knows no one, so it cannot fill what the desktop looked up: a group instance's `group_name`, and the `user_id` of a player whose log line names no id (the desktop finds them in its friend cache). `fieldDiff` on those columns. The real server is signed in and has both caches, so on the owner's run these should be checked row by row, not explained away.
- **Settings.** Resource-load rows are written only with "log resource loads" on, and video titles depend on the YouTube setting. The replay reads the settings from the copied database, so these follow the owner's settings; a difference means the setting changed during the recorded span.

### Consequences

- Good, because the method and its tool are ready: one command, read-only on the owner's data, counts only in what is recorded.
- Bad, because until the owner runs it, the answer rests on synthetic logs that nobody has checked against what VRChat writes today, and on a reference derived from upstream's rules rather than written by a desktop.

## More Information

### Method

`server/scripts/gamelog-replay.ts` (the AGENTS.md §6.2 checklist asks for it again when upstream changes game-log processing):

1. Refuses the live database (`resolveDatabasePath()`) and an output directory inside the repository. Copies the given database, with its `-wal`, twice: `reference.sqlite3`, untouched, and `replay.sqlite3`.
2. In the replay copy, deletes the rows of the seven game-log tables from the first replayed line to five minutes after the last (the window for a desktop noticing the exit).
3. Starts the test harness's fake VRChat in-process and refuses every request off loopback. Opens the replay copy, migrates it with the given user's tables, mounts the server's store graph, and sets the current user so the account's own join is treated as upstream does.
4. For each line from LogDump (`tests/dotnet/LogDump`), in order: at a log file's first line, the game-running flow with `true`; device-only types skipped (`vrc-quit` only closes the session); `parseRawGameLog`, then `addGameLogEntry(line, location)`, with `location` following upstream's two callers (the store's last location while a session runs, as the live path does; otherwise the last `location` line, as the start-up replay does). After a `vrc-quit` line or a file's last line, the session closes: `runLastLocationResetFlow(<that line's time>)`, then the game-running flow with `false`.
5. Waits for upstream's un-awaited writes, flushes the SQLite time-slicer, and compares each table by its unique key (`server/scripts/gamelog-replay-diff.ts`, tested in `server/test/gamelog-replay-diff.test.ts`). Writes `report.json` (every difference) and `summary.md` (counts per table and class).

Two departures from the plan. The session closes after the line that ends it rather than before, because a closing line such as a final `player-left` would otherwise be processed with no session and write nothing. And it closes with `runLastLocationResetFlow` at the line's time before the game-running flow, because that flow stamps its "left" rows with the wall clock (`runLastLocationResetFlow()` with no date): the spec's server closes past sessions at the line's time too ([06 §5.7](../specs/single-owner-sync/06-device-channel.md)). Two classes were added to the plan's: `leftAtCloseMoved`, a desktop's "left" row paired with the replay's for the same player and instance, at or after the close and within the window, so a moved close time is not counted as one `missing` and one `extra`; and `locationTimeAtClose`, a location row whose only difference is `time` and whose time a session close set, so a moved close is not mixed up with a wrong time mid-session.

### Runs on this machine

The three synthetic fixtures in `tests/fixtures/vrchat-logs/`, through LogDump: 45 lines from 3 log files, 14 to 21 February 2026; 6 world joins, 3 world changes started from the menu or a portal, 2 video lines (one a repeat), a portal, an image and a string download, a microphone change, two clean quits and a crash. The machine's time zone was UTC, so LogDump's times are the logs' own.

**Run A, against an empty database** (`migrate --create`): the replay wrote 6 location rows, 28 join and leave rows, 1 portal, 1 video and 1 event row, and 0 resource loads (the setting is off in a new database); 3 sessions closed; no line threw. Each row was checked by hand against the fixture lines and upstream's rules for a desktop watching live: the rows are what that desktop writes, including the location times set at each `location-destination` line and the "left" rows for everyone present when the world changed. With nothing in the reference, the summary calls 32 rows `extra` and 5 `extraLeftAtClose`, as it should.

**Run B, a dry run of the comparison.** The reference was built from run A's rows with what a live desktop writes differently by upstream's rules: it noticed the clean exit without a closing line 4 s after the quit line and the crash 108 s after the last line, knew the id-less player as a friend, and knew the group's name; plus one API world join from play on another device. `summary.md`:

| Table                 | equal | fieldDiff | locationTimeAtClose | missing | extra | extraLeftAtClose | leftAtCloseMoved | apiLocation |
| --------------------- | ----: | --------: | ------------------: | ------: | ----: | ---------------: | ---------------: | ----------: |
| gamelog_location      |     3 |         1 |                   2 |       0 |     0 |                0 |                0 |           1 |
| gamelog_join_leave    |    24 |         1 |                   0 |       0 |     0 |                0 |                3 |           0 |
| gamelog_portal_spawn  |     1 |         0 |                   0 |       0 |     0 |                0 |                0 |           0 |
| gamelog_video_play    |     1 |         0 |                   0 |       0 |     0 |                0 |                0 |           0 |
| gamelog_resource_load |     0 |         0 |                   0 |       0 |     0 |                0 |                0 |           0 |
| gamelog_event         |     1 |         0 |                   0 |       0 |     0 |                0 |                0 |           0 |
| gamelog_external      |     0 |         0 |                   0 |       0 |     0 |                0 |                0 |           0 |

Columns behind the `fieldDiff` rows: `gamelog_location` `group_name` 1; `gamelog_join_leave` `user_id` 1. Every difference falls in an explained class, and the first session's quit, which VRChat follows with a closing `location-destination` line, gives equal rows on both sides.

This shows the tool classifies what it should. It does not show that a real desktop wrote these rows: run B's reference is derived, not recorded.

### To run on the owner's database

The owner, on his own machine, for the original logs of the three fixture sessions once they are recorded, and for one long period of real play:

```bash
dotnet run --project tests/dotnet/LogDump -- <folder holding only the logs to replay> <since, ISO time> <scratch>/lines.jsonl
node --import ./server/register-hooks.mts server/scripts/gamelog-replay.ts \
  --db=<copy of VRCX.sqlite3> --lines=<scratch>/lines.jsonl --user=<his usr_ id> --out=<scratch>/replay
```

Then put the counts from `summary.md` in this record (date range and counts only: no names, ids or URLs), read every `missing`, `extra` and `fieldDiff` in `report.json`, and explain each, and delete the scratch directory (the copies hold the VRChat session).

- **Pass** if every difference falls in the classes above, and the `fieldDiff` on `group_name` and `user_id` are only where the offline replay could not look them up.
- **Pass with narrowed types** if the differences come from particular line types: name them, and they stay on the desktop.
- **Fail** otherwise: D12's fallback, and the owner says so before phase 1 starts.

Things only his data can show: whether the desktop ran during the recorded play (if not, its rows came from its start-up replay, with no session semantics, and `extraLeftAtClose` and `time` differences grow); how far after a crash the desktop's "left" rows lie (the five-minute window may be too short); video titles and resource loads under his settings; and the LogWatcher time zone (LogDump converts the log's local times with the machine's time zone, so run it in the zone the logs were written in, or every time shifts and nothing matches).
