---
status: rejected
date: 2026-12-10
decision-makers: owner
---

# Keep the desktop reader's cursor as a position in the log file

## Context and Problem Statement

The desktop reader forwards VRChat log lines to the server and, after a restart, an outbox overflow or a `restart` answer, replays the log from the last line the server has ([device channel](../architecture/device-channel.md#reader), "Replay into a new stream"). The spec's cursor is a time plus line hashes, because LogWatcher can only start from a time (`SetDateTill`). That leaves two limits ([device channel](../architecture/device-channel.md)):

- **The repeated hour.** When summer time ends the log's local times repeat for an hour, so a line after the change can sort before the cursor, and two lines can share a second and a hash.
- **Parse context.** LogWatcher skips the lines before the cursor without parsing them, so a line after it can come out differently: a `location` item takes its world name from the `Entering Room` line before it, and gets none if that line was before the cursor.

Can the cursor be a position in a log file instead? It passes if the .NET change that exposes the position is small and includes the lock around `Update()`, and a replay from a position emits exactly the lines after it.

## Considered Options

- A time and line hashes, as the spec has it now
- A log file name and the byte offset just after the last line the server has

## Decision Outcome

Rejected: the cursor stays a time plus line hashes. Decided in person by the owner on 10 December 2026. The two limits a position would remove, the repeated hour when summer time ends and a missing world name when a replay starts between an "Entering Room" line and its location line, are rare and stay listed in [`docs/known-limitations.md`](../known-limitations.md); the patch only added conflict surface with upstream, and the reader never used it. The positions patch, `overlay/Dotnet/LogWatcher.Positions.cs` and their tests were removed. Holding back a half-written last line, which the position patch brought with it, is kept on its own: without it a line VRChat is still writing would be parsed in two pieces and lost, so `overlay/Dotnet/LogLineReader.cs`, slimmed to that, stays, used by `patches/split-seams/logwatcher-whole-lines.patch`.

What was proposed, and not taken: provisionally the position, because it passed every check that could run here. Owner to confirm against recorded logs (below) and to accept the patch.

The cursor the device reader builds is, per device:

```json
{ "file": "output_log_2026-02-14_19-58-02.txt", "position": 4024 }
```

`position` is the byte offset just after the last line whose items the server has stored, line ending included. The reader takes lines from `GetWithPositions()`, which returns each item as `[position, fileName, dt, type, ...args]`; it passes `item.slice(1)` to upstream as today, and sends `fileName` and `position` with each event so the server can advance the cursor. To replay it calls `SetPosition(file, position)`, `Reset()`, and drains `GetWithPositions()`.

- A device the server has never seen has no position. Its first replay stays time-based (`SetDateTill`, [device channel](../architecture/device-channel.md)), and from its first stored line on the cursor is a position.
- Live lines still go to both of LogWatcher's lists. `GetLogLines()` returns them without positions, so the reader reads live lines from `GetWithPositions()` and drains `GetLogLines()` only to keep that queue from growing.
- `desktop-mode` comes from no log line; its position is `-1` and it does not move the cursor.

If adopted, the same pull request that builds the reader changes the spec's `cursor` schema and `device` row to this shape, and removes the two limits above and the hash rules from the spec's device channel. The cursor as built is described in [device channel](../architecture/device-channel.md). This record does not edit the spec.

### Consequences

- Good, because a position names one line exactly: the repeated hour and same-second lines no longer matter, and no hashes are needed.
- Good, because a replay parses the cursor's file from its start and emits only the lines from the position on, so they keep their context. The test `A_replay_from_a_position_keeps_the_context_of_the_lines_before_it` shows the world name kept.
- Good, because a last line with no ending yet (VRChat writing it) is held back until it is finished, so it is emitted whole, once. Upstream's `StreamReader` emits the part it can see and later drops the rest, which does not start with a time. A last line that is never finished, as after a crash, is never emitted; in the fixtures that line is one LogWatcher does not parse anyway, and the owner's crashed logs should confirm that is usual.
- Bad, because it is one more upstream patch to carry, kept small: 11 changed lines in `LogWatcher.cs` (the class made `partial`, the reader in the read loop, where the next pass resumes, the file skip, the position record in `AppendLog`, and `SetDateTill()` dropping a start position). The rest is fork code in `overlay/`: `LogWatcher.Positions.cs` and the 103-line `LogLineReader.cs`.
- Bad, because a replay re-reads the cursor's file from its start. On this machine that is about 1.5 to 2 s per 100 MB.
- Neutral: earlier files are skipped by creation time, the order upstream reads them in. Not by name: VRChat names its logs by local time, which repeats when summer time ends, so a file created after the change can sort before the one created just before it (`A_replay_follows_creation_order_not_names`). If VRChat has deleted the cursor's file, every file left is read whole, which is what the replay needs, since VRChat deletes its oldest logs.

## More Information

### What was built

- `patches/split-seams/logwatcher-line-positions.patch`, the hooks above. It stays separate from `logwatcher-update-lock.patch`, which holds the lock around `Update()`: the lock fixes a crash that exists whatever cursor the reader uses, and it is needed even if this patch is not adopted.
- `overlay/Dotnet/LogWatcher.Positions.cs`, the fork half of the partial class: `SetPosition`, `GetWithPositions`, the file skip and the position record. Positions are kept in a `ConditionalWeakTable` keyed by the item, so `Get()` and the reset in `Update()` are untouched: an item they drop takes its position with it.
- `overlay/Dotnet/LogLineReader.cs`: reads lines as `StreamReader.ReadLine()` does (`\n`, `\r\n` or a lone `\r`; a UTF-8 byte order mark skipped), holds back a last line with no ending, and knows the offset after each one. `StreamReader` cannot give it: its stream position is wherever its buffer stopped, which is why upstream only stores `logContext.Position` at the end of the file.
- `tests/dotnet/VRCX.Tests/LogWatcherPositionTests.cs`.

### Results

Run on Windows 11 with the .NET 10 SDK, `dotnet test tests/dotnet/VRCX.Tests`: 70 passed, none failed, including the existing golden-file tests (the new reader emits the same items as `StreamReader` for all three fixtures) and the `Update()` race test.

| Test                                                                   | What it shows                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `A_replay_from_any_recorded_position_emits_exactly_the_items_after_it` | For each fixture (CRLF with a quit, CRLF crash with no final line ending, LF with multi-byte names), every position is a line end, and a replay from every position emits exactly the items after it |
| `Positions_count_bytes_not_characters`                                 | Japanese and emoji names, mixed CRLF and LF: positions are the UTF-8 byte ends                                                                                                                       |
| `A_byte_order_mark_is_counted_and_skipped`                             | A BOM moves positions by 3 and does not reach the first line                                                                                                                                         |
| `A_line_with_no_ending_yet_is_held_back_until_it_is_finished`          | A last line with no ending is held back; once finished it is emitted whole, live and in a replay from the position before it                                                                         |
| `A_replay_follows_creation_order_not_names`                            | Two files whose names sort against their creation order: the replay follows creation                                                                                                                 |
| `SetDateTill_drops_the_start_position`                                 | `SetDateTill()` after `SetPosition()` replays by time again                                                                                                                                          |
| `A_replay_from_a_position_keeps_the_context_of_the_lines_before_it`    | A position between `Entering Room` and `Joining` still gives the world name                                                                                                                          |
| `A_replay_skips_earlier_files_and_reads_later_files_whole`             | File rotation: earlier files skipped, the cursor's file from the position, later files whole                                                                                                         |
| `Reset_replays_from_the_position_and_live_lines_carry_positions`       | `SetPosition` and `Reset()` on a running watcher; live lines carry positions; `desktop-mode` has `-1`                                                                                                |

Cost, measured on a 100 MB log of 1,000,000 lines (the first fixture repeated, 650,000 items), five alternating runs of each build, a full first pass through `Get()`: 932 ms fastest and 1,138 ms mean before the patch, 1,492 ms and 2,026 ms after, so roughly 0.6 to 0.9 s more per 650,000 items. Almost all of it is the `ConditionalWeakTable`, one entry per item; reading the lines costs about 50 ms more per 100 MB than `StreamReader`. A list of positions kept beside `m_LogList` cost about 7%, but needs edits in `Get()` and `Update()`; the smaller patch was preferred. The machine was running other work, so the figures are rough.

### Still to confirm

- **The owner's recorded logs.** The fixtures are synthetic. Run `A_replay_from_any_recorded_position_emits_exactly_the_items_after_it` over the recorded, anonymised logs when they are added to `tests/fixtures/vrchat-logs/` (add each to its `InlineData` list): it checks every position in a real file. In particular whether VRChat on Windows and under Proton writes CRLF, LF or a BOM, and whether a long session's file size makes that re-read noticeable.
- **Linux.** Only the Windows leg ran here; CI's Linux .NET leg runs the same tests.
- **The decision.** If the owner does not adopt it, the patch, the reader and the position tests are dropped and the time-and-hash cursor stays with its limits.
