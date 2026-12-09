using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using Xunit;

namespace VRCX.Tests
{
    /// <summary>
    /// LogWatcher's byte positions: every item carries the offset just after the line it came from, and a replay
    /// started from one of those offsets emits exactly the items after it. The desktop reader can then keep its cursor
    /// as a file and an offset, which neither the repeated hour at the end of summer time nor a reset parse context
    /// can move.
    /// </summary>
    [Collection("LogWatcher")]
    public sealed class LogWatcherPositionTests : IDisposable
    {
        private const string LogTimeFormat = "yyyy.MM.dd HH:mm:ss";

        private readonly string _logDirectory =
            Path.Combine(Path.GetTempPath(), "vrcx-logwatcher-position-tests-" + Guid.NewGuid().ToString("N"));

        public LogWatcherPositionTests()
        {
            Directory.CreateDirectory(_logDirectory);
            Program.AppApiInstance.LogDirectory = _logDirectory;
        }

        public void Dispose()
        {
            try
            {
                Directory.Delete(_logDirectory, true);
            }
            catch (IOException)
            {
            }
        }

        [Theory]
        [InlineData("output_log_2026-02-14_19-58-02.txt")] // CRLF, a clean quit
        [InlineData("output_log_2026-02-17_21-03-40.txt")] // CRLF, a crash with no final line ending
        [InlineData("output_log_2026-02-21_14-30-11.txt")] // LF, multi-byte names
        public void A_replay_from_any_recorded_position_emits_exactly_the_items_after_it(string fixture)
        {
            var fixtureDirectory = Path.Combine(AppContext.BaseDirectory, "fixtures", "vrchat-logs");
            File.Copy(Path.Combine(fixtureDirectory, fixture), Path.Combine(_logDirectory, fixture));

            var all = DrainFrom(fixture, 0);
            Assert.NotEmpty(all);
            Assert.Equal(DrainByTime(), all.Select(item => item.Item));

            var bytes = File.ReadAllBytes(Path.Combine(_logDirectory, fixture));
            foreach (var (position, _) in all)
                Assert.True(IsLineEnd(bytes, position), $"{position} is not the end of a line");

            foreach (var position in all.Select(item => item.Position).Distinct())
            {
                var expected = all.Where(item => item.Position > position).ToList();
                Assert.Equal(Serialise(expected), Serialise(DrainFrom(fixture, position)));
            }
        }

        [Fact]
        public void Positions_count_bytes_not_characters()
        {
            var now = DateTime.Now;
            var lines = new[]
            {
                LogLine(now.AddMinutes(-3), "[Behaviour] OnPlayerJoined ユーザー名 (usr_00000000-0000-4000-8000-000000000001)", "\r\n"),
                LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerJoined Ünïcødé 🎉 (usr_00000000-0000-4000-8000-000000000002)", "\n"),
                LogLine(now.AddMinutes(-1), "[Behaviour] OnPlayerJoined Player 003 (usr_00000000-0000-4000-8000-000000000003)", "\r\n")
            };
            Write("output_log_bytes.txt", string.Concat(lines));

            var items = DrainFrom("output_log_bytes.txt", 0);

            var ends = new List<long>();
            long end = 0;
            foreach (var line in lines)
                ends.Add(end += Encoding.UTF8.GetByteCount(line));
            Assert.Equal(ends, items.Select(item => item.Position));
            Assert.Equal(new[] { "ユーザー名", "Ünïcødé 🎉", "Player 003" }, items.Select(item => item.Item[3]));
        }

        [Fact]
        public void A_byte_order_mark_is_counted_and_skipped()
        {
            var now = DateTime.Now;
            var line = LogLine(now.AddMinutes(-1), "[Behaviour] OnPlayerJoined Player 001", "\r\n");
            File.WriteAllBytes(
                Path.Combine(_logDirectory, "output_log_bom.txt"),
                Encoding.UTF8.GetPreamble().Concat(Encoding.UTF8.GetBytes(line)).ToArray());

            var item = Assert.Single(DrainFrom("output_log_bom.txt", 0));

            Assert.Equal(3 + Encoding.UTF8.GetByteCount(line), item.Position);
            Assert.Equal("player-joined", item.Item[2]);
        }

        /// <summary>
        /// A file that stops mid-line, as after a crash or while VRChat is writing, emits that last line as upstream
        /// always has, and its position is the end of the file. If VRChat later finishes the line, a replay from that
        /// position does not emit it again: the finished line starts before the position.
        /// </summary>
        [Fact]
        public void A_truncated_last_line_ends_at_the_end_of_the_file()
        {
            var now = DateTime.Now;
            var complete = LogLine(now.AddMinutes(-3), "[Behaviour] OnPlayerJoined Player 001", "\r\n");
            var truncated = LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerJoined Player 002", "");
            var log = Write("output_log_truncated.txt", complete + truncated);

            var items = DrainFrom("output_log_truncated.txt", 0);
            Assert.Equal(new[] { "Player 001", "Player 002" }, items.Select(item => item.Item[3]));
            Assert.Equal(new FileInfo(log).Length, items[1].Position);

            File.AppendAllText(log, " (usr_00000000-0000-4000-8000-000000000002)\r\n" +
                                    LogLine(now.AddMinutes(-1), "[Behaviour] OnPlayerLeft Player 001", "\r\n"));
            var replayed = DrainFrom("output_log_truncated.txt", items[1].Position);

            Assert.Equal("player-left", Assert.Single(replayed).Item[2]);
        }

        /// <summary>
        /// A location item takes its world name from the "Entering Room" line before it. A replay from a time skips
        /// that line and emits the location with no world name; a replay from a position parses it without emitting
        /// it.
        /// </summary>
        [Fact]
        public void A_replay_from_a_position_keeps_the_context_of_the_lines_before_it()
        {
            var now = DateTime.Now;
            var entering = LogLine(now.AddMinutes(-3), "[Behaviour] Entering Room: World 001", "\r\n");
            var joining = LogLine(
                now.AddMinutes(-2),
                "[Behaviour] Joining wrld_00000000-0000-4000-8000-0000000000a1:10001~region(eu)",
                "\r\n");
            Write("output_log_context.txt", entering + joining);

            var item = Assert.Single(DrainFrom("output_log_context.txt", Encoding.UTF8.GetByteCount(entering)));

            Assert.Equal("location", item.Item[2]);
            Assert.Equal("World 001", item.Item[4]);
        }

        [Fact]
        public void A_replay_skips_earlier_files_and_reads_later_files_whole()
        {
            var now = DateTime.Now;
            Write(
                "output_log_2026-02-01_10-00-00.txt",
                LogLine(now.AddMinutes(-9), "[Behaviour] OnPlayerJoined Player 001", "\r\n"));
            Thread.Sleep(50);
            var first = LogLine(now.AddMinutes(-8), "[Behaviour] OnPlayerJoined Player 002", "\r\n");
            Write(
                "output_log_2026-02-01_11-00-00.txt",
                first + LogLine(now.AddMinutes(-7), "[Behaviour] OnPlayerJoined Player 003", "\r\n"));
            Thread.Sleep(50);
            Write(
                "output_log_2026-02-01_12-00-00.txt",
                LogLine(now.AddMinutes(-6), "[Behaviour] OnPlayerJoined Player 004", "\r\n") +
                LogLine(now.AddMinutes(-5), "[Behaviour] OnPlayerJoined Player 005", "\r\n"));

            var replayed = DrainFrom("output_log_2026-02-01_11-00-00.txt", Encoding.UTF8.GetByteCount(first));

            Assert.Equal(
                new[] { "Player 003", "Player 004", "Player 005" },
                replayed.Select(item => item.Item[3]));
            Assert.Equal(
                new[] { "output_log_2026-02-01_11-00-00.txt", "output_log_2026-02-01_12-00-00.txt" },
                replayed.Select(item => item.Item[0]).Distinct());
        }

        /// <summary>
        /// The desktop reader's replay: SetPosition() and Reset() on a watcher that has already read the file, then
        /// Get(). Lines added live carry their positions too; desktop-mode, which comes from no line, has none.
        /// </summary>
        [Fact]
        public void Reset_replays_from_the_position_and_live_lines_carry_positions()
        {
            var now = DateTime.Now;
            var first = LogLine(now.AddMinutes(-4), "[Behaviour] OnPlayerJoined Player 001", "\r\n");
            var log = Write(
                "output_log_live.txt",
                first + LogLine(now.AddMinutes(-3), "[Behaviour] OnPlayerJoined Player 002", "\r\n"));

            var watcher = Start("output_log_live.txt", 0);
            Assert.Equal(2, Drain(watcher).Count);

            watcher.SetPosition("output_log_live.txt", Encoding.UTF8.GetByteCount(first));
            watcher.Reset();
            Assert.Equal("Player 002", Assert.Single(Drain(watcher)).Item[3]);

            File.AppendAllText(log, LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerLeft Player 002", "\r\n"));
            var live = Assert.Single(Drain(watcher));
            Assert.Equal("player-left", live.Item[2]);
            Assert.Equal(new FileInfo(log).Length, live.Position);

            watcher.AppendDesktopMode();
            var desktopMode = Assert.Single(Drain(watcher));
            Assert.Equal("desktop-mode", desktopMode.Item[2]);
            Assert.Equal(-1, desktopMode.Position);
        }

        private static bool IsLineEnd(byte[] bytes, long position) =>
            position == bytes.Length || bytes[position - 1] == '\n' || (bytes[position - 1] == '\r' && bytes[position] != '\n');

        private List<(long Position, string[] Item)> DrainFrom(string fileName, long position) =>
            Drain(Start(fileName, position));

        private static LogWatcher Start(string fileName, long position)
        {
            var watcher = new LogWatcher();
            // Init() starts the watcher thread and Exit() ends it, so only Get() below reads the files.
            watcher.Init();
            watcher.Exit();
            watcher.SetPosition(fileName, position);
            return watcher;
        }

        private static List<(long Position, string[] Item)> Drain(LogWatcher watcher)
        {
            var items = new List<(long, string[])>();
            while (true)
            {
                var batch = watcher.GetWithPositions();
                if (batch.Length == 0)
                    return items;
                items.AddRange(batch.Select(row => (long.Parse(row[0], CultureInfo.InvariantCulture), row[1..])));
            }
        }

        private static List<string[]> DrainByTime()
        {
            var watcher = new LogWatcher();
            watcher.Init();
            watcher.Exit();
            watcher.SetDateTill("2000-01-01T00:00:00Z");
            var items = new List<string[]>();
            while (true)
            {
                var batch = watcher.Get();
                if (batch.Length == 0)
                    return items;
                items.AddRange(batch);
            }
        }

        private static List<string> Serialise(IEnumerable<(long Position, string[] Item)> items) =>
            items.Select(item => item.Position + " " + JsonSerializer.Serialize(item.Item)).ToList();

        private string Write(string fileName, string text)
        {
            var path = Path.Combine(_logDirectory, fileName);
            File.WriteAllText(path, text, new UTF8Encoding(false));
            return path;
        }

        private static string LogLine(DateTime localTime, string message, string ending) =>
            localTime.ToString(LogTimeFormat, CultureInfo.InvariantCulture) + " Log        -  " + message + ending;
    }
}
