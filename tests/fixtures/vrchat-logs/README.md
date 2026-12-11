# VRChat log fixtures

VRChat `output_log_*.txt` files that the .NET LogWatcher test (`tests/dotnet/VRCX.Tests/LogWatcherTests.cs`) reads, each with a golden file of what LogWatcher emits for it. Tools that need a device's game-log lines (`tests/dotnet/LogDump`) take them from here too.

Nothing here may hold a real person's data. `node scripts/check-fixtures.mts` fails on a `usr_` id the anonymiser did not make (those are all of the form `usr_00000000-0000-4000-8000-0123456789ab`, the last 12 digits varying) and on a join or leave line naming anyone but `Player NNN`. CI and the pre-commit hook run it.

## The files

All three logs are synthetic, written by hand to LogWatcher's line formats. Recorded, anonymised logs from the owner's own play are still to come; until they arrive, nothing here has been checked against what VRChat writes today.

| File                                 | What it is                                                                                                                                          |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `output_log_2026-02-14_19-58-02.txt` | Synthetic. A VR evening: three worlds, joins and leaves, avatar changes, two videos, a portal, a screenshot, a string download, a clean quit. CRLF. |
| `output_log_2026-02-17_21-03-40.txt` | Synthetic. A crash: two worlds, then the file stops with no quit line and no final line ending. CRLF.                                               |
| `output_log_2026-02-21_14-30-11.txt` | Synthetic. Desktop mode, a microphone change, a kept avatar name with multi-byte characters, a clean quit. LF.                                      |

`<name>.expected.json` lists every item LogWatcher's `Get()` returns for `<name>.txt`, one array per line: `[fileName, time, type, ...]`. LogWatcher reports times in UTC converted from the log's local time; the golden files hold the local wall-clock time instead, so the test passes in any time zone.

The `.txt` files are stored byte for byte (`.gitattributes`), so line endings stay as recorded, and the formatter skips the golden files, which the test writes.

## Adding a recorded log

Only the owner records logs, from his own play. The person reviewing the pull request never handles a raw log.

1. Play a session that covers what you want to test (world hops, videos, a quit or a crash). VRChat writes the log to `%USERPROFILE%\AppData\LocalLow\VRChat\VRChat\output_log_*.txt` on Windows, or the same path inside the Proton prefix on Linux.
2. Copy it somewhere outside the repository and anonymise it there:

   ```bash
   node scripts/anonymise-vrchat-log.mts <copy of output_log_*.txt> <scratch>/output_log_<same date>.txt [--keep-names=<file>]
   ```

   Ids become fakes from an HMAC with a key that is never saved; display names become `Player NNN`, worlds `World NNN`, avatars `Avatar NNN`; URLs keep only their host; instance nonces, IP addresses, Steam ids and the user folder in paths are replaced. `--keep-names` takes a file with one world or avatar name per line to keep, such as your own.

3. Read the result through. The anonymiser replaces what it recognises; free text such as chat logged by a world can still carry something personal. Cut what you would not publish, keeping whole lines.
4. Trim it to what the test needs, if it is long, then copy it here and run `node scripts/check-fixtures.mts`.
5. Add its name to the `InlineData` list of `Emits_the_recorded_lines` and write its golden file with `UPDATE_GOLDEN=1 dotnet test tests/dotnet/VRCX.Tests`. Read the golden file through too: it is what the test will hold LogWatcher to.
6. Delete the raw copy.
