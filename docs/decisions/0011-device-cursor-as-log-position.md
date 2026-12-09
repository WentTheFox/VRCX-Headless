---
status: proposed
date: 2026-12-09
decision-makers: owner
---

# Keep the desktop reader's cursor as a position in the log file

## Context and Problem Statement

The desktop reader forwards VRChat log lines to the server and, after a restart, an outbox overflow or a `restart` answer, replays the log from the last line the server has ([06 §3](../specs/single-owner-sync/06-device-channel.md), "Replay from the cursor"). The spec's cursor is a time plus line hashes, because LogWatcher can only start from a time (`SetDateTill`). That leaves two limits ([06 §11](../specs/single-owner-sync/06-device-channel.md)):

- **The repeated hour.** When summer time ends the log's local times repeat for an hour, so a line after the change can sort before the cursor, and two lines can share a second and a hash.
- **Parse context.** LogWatcher skips the lines before the cursor without parsing them, so a line after it can come out differently: a `location` item takes its world name from the `Entering Room` line before it, and gets none if that line was before the cursor.

Can the cursor be a position in a log file instead? It passes if the .NET change that exposes the position is small and includes the lock around `Update()`, and a replay from a position emits exactly the lines after it.

## Considered Options

- A time and line hashes, as the spec has it now
- A log file name and the byte offset just after the last line the server has

## Decision Outcome

Provisionally the position, because it passed every check that could run here. Owner to confirm against recorded logs (below) and to accept the patch.

The cursor the device reader builds is, per device:

```json
{ "file": "output_log_2026-02-14_19-58-02.txt", "position": 4024 }
```

`position` is the byte offset just after the last line whose items the server has stored, line ending included. The reader takes lines from `GetWithPositions()`, which returns each item as `[position, fileName, dt, type, ...args]`; it passes `item.slice(1)` to upstream as today, and sends `fileName` and `position` with each event so the server can advance the cursor. To replay it calls `SetPosition(file, position)`, `Reset()`, and drains `GetWithPositions()`.

- A device the server has never seen has no position. Its first replay stays time-based (`SetDateTill`, [06 §2.1](../specs/single-owner-sync/06-device-channel.md)), and from its first stored line on the cursor is a position.
- Live lines still go to both of LogWatcher's lists. `GetLogLines()` returns them without positions, so the reader reads live lines from `GetWithPositions()` and drains `GetLogLines()` only to keep that queue from growing.
- `desktop-mode` comes from no log line; its position is `-1` and it does not move the cursor.

If adopted, the same pull request that builds the reader changes [appendix B](../specs/single-owner-sync/appendix-b-schemas.md) §2's `cursor` and §4's `device` row to this shape, and removes the two limits above from [06 §11](../specs/single-owner-sync/06-device-channel.md) and the hash rules from 06 §3 and §4. This record does not edit the spec.

### Consequences

- Good, because a position names one line exactly: the repeated hour and same-second lines no longer matter, and no hashes are needed.
- Good, because a replay parses the cursor's file from its start and emits only the lines from the position on, so they keep their context. The test `A_replay_from_a_position_keeps_the_context_of_the_lines_before_it` shows the world name kept.
- Good, because a line that was cut off when it was read (a crash, or VRChat mid-write) is emitted as upstream always did, its position is the end of the file, and once VRChat finishes the line a replay does not emit it again: lines that start before the position are never emitted.
- Bad, because it is one more upstream patch to carry: 74 lines added and 2 changed in `LogWatcher.cs` (50 of them code, the rest comments and blank lines), plus an 89-line fork reader in `overlay/`.
- Bad, because a replay re-reads the cursor's file from its start. On this machine that is about 1 s per 100 MB.
- Neutral: files are ordered by name for the replay, which VRChat dates (`output_log_<date>_<time>.txt`); upstream orders by creation time, which gives the same order for VRChat's own files. If VRChat has deleted the cursor's file, every later file is read whole, which is what the replay needs.

## More Information

### What was built

- `patches/split-seams/logwatcher-line-positions.patch`, on top of `logwatcher-update-lock.patch`, which already holds the lock around `Update()` and is kept as its own patch rather than folded into this one. LogWatcher records each line's start and end offsets in its read loop; `AppendLog` skips items from lines that start before the start position and stores each item's end offset in a list kept in step with `m_LogList`; `Get()` takes from both lists; `SetPosition` and `GetWithPositions` are new. `Get()` and `SetDateTill()` behave as before.
- `overlay/Dotnet/LogLineReader.cs`: reads lines as `StreamReader.ReadLine()` does (`\n`, `\r\n` or a lone `\r`; a UTF-8 byte order mark skipped; a last line with no ending returned) and knows the offset after each one. `StreamReader` cannot give it: its stream position is wherever its buffer stopped, which is why upstream only stores `logContext.Position` at the end of the file.
- `tests/dotnet/VRCX.Tests/LogWatcherPositionTests.cs`.

### Results

Run on Windows 11 with the .NET 10 SDK, `dotnet test tests/dotnet/VRCX.Tests`: 68 passed, none failed, including the existing golden-file tests (the new reader emits the same items as `StreamReader` for all three fixtures) and the `Update()` race test.

| Test                                                                   | What it shows                                                                                                                                                                                        |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `A_replay_from_any_recorded_position_emits_exactly_the_items_after_it` | For each fixture (CRLF with a quit, CRLF crash with no final line ending, LF with multi-byte names), every position is a line end, and a replay from every position emits exactly the items after it |
| `Positions_count_bytes_not_characters`                                 | Japanese and emoji names, mixed CRLF and LF: positions are the UTF-8 byte ends                                                                                                                       |
| `A_byte_order_mark_is_counted_and_skipped`                             | A BOM moves positions by 3 and does not reach the first line                                                                                                                                         |
| `A_truncated_last_line_ends_at_the_end_of_the_file`                    | A cut-off last line ends at the file's end; once finished, a replay does not emit it again                                                                                                           |
| `A_replay_from_a_position_keeps_the_context_of_the_lines_before_it`    | A position between `Entering Room` and `Joining` still gives the world name                                                                                                                          |
| `A_replay_skips_earlier_files_and_reads_later_files_whole`             | File rotation: earlier files skipped, the cursor's file from the position, later files whole                                                                                                         |
| `Reset_replays_from_the_position_and_live_lines_carry_positions`       | `SetPosition` and `Reset()` on a running watcher; live lines carry positions; `desktop-mode` has `-1`                                                                                                |

Cost, measured on a 100 MB log of 1,000,000 lines (the first fixture repeated, 650,000 items), five alternating runs of each build, a full first pass through `Get()`: 909 ms fastest and 1,031 ms mean before the patch, 998 ms and 1,098 ms after, about 7% slower. Reading the lines alone, without parsing, costs about 50 ms more per 100 MB than `StreamReader`. The machine was running other work at the time, so the figures are rough.

### Still to confirm

- **The owner's recorded logs.** The fixtures are synthetic. Run `A_replay_from_any_recorded_position_emits_exactly_the_items_after_it` over the recorded, anonymised logs when they are added to `tests/fixtures/vrchat-logs/` (add each to its `InlineData` list): it checks every position in a real file. In particular whether VRChat on Windows and under Proton writes CRLF, LF or a BOM, and whether a long session's file size makes the 1 s per 100 MB re-read noticeable.
- **Linux.** Only the Windows leg ran here; CI's Linux .NET leg runs the same tests.
- **The decision.** If the owner does not adopt it, the patch, the reader and the position tests are dropped and the time-and-hash cursor stays with its limits.
