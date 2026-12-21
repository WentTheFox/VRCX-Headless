using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Threading;
using Xunit;

namespace VRCX.Tests
{
    /// <summary>
    /// Upstream's LogWatcher against log files in a scratch directory. The device channel reads the game log through
    /// it, so these pin what it emits for recorded plays and how it behaves around Reset() and live lines.
    /// LogWatcher takes its directory from the static Program stub; xunit runs the tests of one collection one at a
    /// time, and every class that calls Init() is in this one.
    /// </summary>
    [Collection("LogWatcher")]
    public sealed class LogWatcherTests : IDisposable
    {
        // Before every fixture, so SetDateTill lets all of their lines through.
        private const string BeforeTheFixtures = "2000-01-01T00:00:00Z";
        private const string LogTimeFormat = "yyyy.MM.dd HH:mm:ss";

        private static readonly JsonSerializerOptions GoldenJson = new()
        {
            Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        };

        private readonly string _logDirectory =
            Path.Combine(Path.GetTempPath(), "vrcx-logwatcher-tests-" + Guid.NewGuid().ToString("N"));

        private readonly LogWatcher _watcher = new();
        private bool _threadRunning;

        public LogWatcherTests()
        {
            Directory.CreateDirectory(_logDirectory);
            Program.AppApiInstance.LogDirectory = _logDirectory;
        }

        public void Dispose()
        {
            if (_threadRunning)
                _watcher.Exit();

            try
            {
                Directory.Delete(_logDirectory, true);
            }
            catch (IOException)
            {
            }
        }

        [Theory]
        [InlineData("output_log_2026-02-14_19-58-02.txt")]
        [InlineData("output_log_2026-02-17_21-03-40.txt")]
        [InlineData("output_log_2026-02-21_14-30-11.txt")]
        public void Emits_the_recorded_lines(string fixture)
        {
            var fixtureDirectory = Path.Combine(AppContext.BaseDirectory, "fixtures", "vrchat-logs");
            File.Copy(Path.Combine(fixtureDirectory, fixture), Path.Combine(_logDirectory, fixture));
            StartWithoutThread(BeforeTheFixtures);

            var actual = Drain().Select(ToWallClock).Select(Serialise).ToList();

            var goldenPath = Path.Combine(
                fixtureDirectory,
                Path.GetFileNameWithoutExtension(fixture) + ".expected.json");
            if (Environment.GetEnvironmentVariable("UPDATE_GOLDEN") == "1")
            {
                goldenPath = Path.Combine(SourceFixtureDirectory(), Path.GetFileName(goldenPath));
                var golden = "[\n" + string.Join(",\n", actual.Select(item => "    " + item)) + "\n]\n";
                File.WriteAllText(goldenPath, golden, new UTF8Encoding(false));
            }

            var expected = JsonSerializer
                .Deserialize<List<string[]>>(File.ReadAllText(goldenPath))
                .Select(Serialise)
                .ToList();
            Assert.Equal(expected, actual);
        }

        [Fact]
        public void Live_lines_go_to_the_queue_after_the_first_pass()
        {
            var now = DateTime.Now;
            var log = Path.Combine(_logDirectory, "output_log_live.txt");
            File.WriteAllText(log, LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerJoined Player 001"));
            StartWithoutThread(now.AddMinutes(-10).ToString("o", CultureInfo.InvariantCulture));

            var firstPass = Drain();
            Assert.Single(firstPass);
            Assert.Empty(_watcher.GetLogLines());

            File.AppendAllText(log, LogLine(now.AddMinutes(-1), "[Behaviour] OnPlayerLeft Player 001"));
            var live = Drain();
            var queued = _watcher.GetLogLines();

            Assert.Equal("player-left", Assert.Single(live)[2]);
            Assert.Equal(live.Select(item => JsonSerializer.Serialize(item)), queued);
        }

        /// <summary>
        /// What the desktop reader does to replay from a cursor: SetDateTill(), Reset(), then drain Get(), which runs
        /// the pass itself. The replay is a first pass again, so nothing reaches the live queue.
        /// </summary>
        [Fact]
        public void Get_after_Reset_replays_only_the_lines_after_SetDateTill()
        {
            var now = DateTime.Now;
            var log = new StringBuilder();
            for (var i = 1; i <= 4; i++)
                log.Append(LogLine(now.AddMinutes(-50 + i * 10), $"[Behaviour] OnPlayerJoined Player 00{i}"));
            File.WriteAllText(Path.Combine(_logDirectory, "output_log_reset.txt"), log.ToString());

            StartWithoutThread(now.AddMinutes(-60).ToString("o", CultureInfo.InvariantCulture));
            Assert.Equal(4, Drain().Count);

            // Between the second line (-30 min) and the third (-20 min).
            _watcher.SetDateTill(now.AddMinutes(-25).ToString("o", CultureInfo.InvariantCulture));
            _watcher.Reset();

            var replayed = Drain().Select(item => item[3]);
            Assert.Equal(new[] { "Player 003", "Player 004" }, replayed);
            Assert.Empty(_watcher.GetLogLines());
        }

        /// <summary>
        /// VRChat writes a line while the game runs, so a pass can reach the end of the file halfway through one. That
        /// half is held back, and the line is emitted once, whole, after VRChat finishes it, not parsed in two pieces.
        /// </summary>
        [Fact]
        public void A_half_written_last_line_is_read_once_whole_after_it_is_finished()
        {
            var now = DateTime.Now;
            var log = Path.Combine(_logDirectory, "output_log_unfinished.txt");
            var joined = LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerJoined Player 002 (usr_00000000-0000-4000-8000-000000000002)");
            var cut = joined.IndexOf(" (usr_", StringComparison.Ordinal);
            File.WriteAllText(log, LogLine(now.AddMinutes(-3), "[Behaviour] OnPlayerJoined Player 001") + joined[..cut]);
            StartWithoutThread(now.AddMinutes(-10).ToString("o", CultureInfo.InvariantCulture));

            Assert.Equal("Player 001", Assert.Single(Drain())[3]);

            File.AppendAllText(log, joined[cut..]);
            var item = Assert.Single(Drain());

            Assert.Equal("player-joined", item[2]);
            Assert.Equal("Player 002", item[3]);
            Assert.Equal("usr_00000000-0000-4000-8000-000000000002", item[4]);
        }

        [Fact]
        public void File_change_is_followed()
        {
            var now = DateTime.Now;
            var first = Path.Combine(_logDirectory, "output_log_first.txt");
            File.WriteAllText(first, LogLine(now.AddMinutes(-3), "[Behaviour] OnPlayerJoined Player 001"));
            StartWithoutThread(now.AddMinutes(-10).ToString("o", CultureInfo.InvariantCulture));

            Assert.Equal("output_log_first.txt", Assert.Single(Drain())[0]);

            // A later creation time, so the new file sorts after the old one as VRChat's next session would.
            Thread.Sleep(50);
            File.WriteAllText(
                Path.Combine(_logDirectory, "output_log_second.txt"),
                LogLine(now.AddMinutes(-2), "[Behaviour] OnPlayerJoined Player 002") +
                LogLine(now.AddMinutes(-1), "[Behaviour] OnPlayerJoined Player 003"));

            var fromSecond = Drain();
            Assert.Equal(new[] { "Player 002", "Player 003" }, fromSecond.Select(item => item[3]));
            Assert.All(fromSecond, item => Assert.Equal("output_log_second.txt", item[0]));
        }

        /// <summary>
        /// AppApi answers VrcClosedGracefully() from LogWatcher.Instance, while the Electron client creates and starts
        /// a watcher of its own and Instance never reads a line. The crash check must still see the quit that watcher
        /// read, or every clean quit reads as a crash and VRChat is relaunched.
        /// </summary>
        [Fact]
        public void A_quit_read_by_any_watcher_is_seen_through_Instance()
        {
            Assert.NotSame(LogWatcher.Instance, _watcher);
            var now = DateTime.Now;
            var log = Path.Combine(_logDirectory, "output_log_quit.txt");
            File.WriteAllText(
                log,
                LogLine(now.AddMinutes(-3), "[Behaviour] Joining wrld_00000000-0000-4000-8000-000000000001:12345~region(eu)"));
            StartWithoutThread(now.AddMinutes(-10).ToString("o", CultureInfo.InvariantCulture));
            Drain();
            Assert.False(LogWatcher.Instance.VrcClosedGracefully);

            File.AppendAllText(log, LogLine(now.AddMinutes(-2), "VRCApplication: HandleApplicationQuit at 1224.651"));
            Drain();
            Assert.True(LogWatcher.Instance.VrcClosedGracefully);

            // The next play's first join clears it again.
            File.AppendAllText(
                log,
                LogLine(now.AddMinutes(-1), "[Behaviour] Joining wrld_00000000-0000-4000-8000-000000000001:12345~region(eu)"));
            Drain();
            Assert.False(LogWatcher.Instance.VrcClosedGracefully);
        }

        /// <summary>
        /// The desktop reader calls Reset() and then Get() while the watcher thread runs Update() on its own. Without
        /// the lock around Update() the two passes corrupt its file map, and an exception that escapes Update() on the
        /// watcher thread ends the test host, which fails the run as surely as an assertion would.
        /// </summary>
        [Fact]
        public void Reset_and_Get_do_not_race_Update()
        {
            var now = DateTime.Now;
            var log = new StringBuilder();
            for (var i = 0; i < 200; i++)
                log.Append(LogLine(now.AddMinutes(-30).AddSeconds(i), $"[Behaviour] OnPlayerJoined Player {i:000}"));
            File.WriteAllText(Path.Combine(_logDirectory, "output_log_race.txt"), log.ToString());
            StartWithThread(now.AddMinutes(-60).ToString("o", CultureInfo.InvariantCulture));

            var errors = new List<Exception>();
            var stop = DateTime.UtcNow.AddSeconds(10);
            var resetter = new Thread(() => Hammer(stop, errors, () => _watcher.Reset()));
            var getter = new Thread(() => Hammer(stop, errors, () => _watcher.Get()));
            resetter.Start();
            getter.Start();

            Assert.True(resetter.Join(TimeSpan.FromSeconds(30)), "Reset() hung");
            Assert.True(getter.Join(TimeSpan.FromSeconds(30)), "Get() hung");
            Assert.Empty(errors);

            var field = typeof(LogWatcher).GetField("m_Thread", BindingFlags.NonPublic | BindingFlags.Instance);
            Assert.NotNull(field);
            var watcherThread = (Thread)field.GetValue(_watcher);
            Assert.NotNull(watcherThread);
            Assert.True(watcherThread.IsAlive, "the watcher thread ended");
        }

        private static void Hammer(DateTime stop, List<Exception> errors, Action action)
        {
            try
            {
                while (DateTime.UtcNow < stop)
                    action();
            }
            catch (Exception ex)
            {
                lock (errors)
                    errors.Add(ex);
            }
        }

        /// <summary>
        /// Init() always starts the watcher thread, and Exit() ends it; Get() still runs Update() itself, so the
        /// test drives every pass and none can race.
        /// </summary>
        private void StartWithoutThread(string since)
        {
            _watcher.Init();
            _watcher.Exit();
            _watcher.SetDateTill(since);
        }

        private void StartWithThread(string since)
        {
            _watcher.SetDateTill(since);
            _watcher.Init();
            _threadRunning = true;
        }

        private List<string[]> Drain()
        {
            var items = new List<string[]>();
            while (true)
            {
                var batch = _watcher.Get();
                if (batch.Length == 0)
                    return items;
                items.AddRange(batch);
            }
        }

        private static string LogLine(DateTime localTime, string message) =>
            localTime.ToString(LogTimeFormat, CultureInfo.InvariantCulture) + " Log        -  " + message + "\r\n";

        /// <summary>
        /// LogWatcher turns the log's local times into UTC, so the golden files hold the local wall-clock time
        /// instead: the same on every machine whatever its time zone.
        /// </summary>
        private static string[] ToWallClock(string[] item)
        {
            var copy = (string[])item.Clone();
            copy[1] = DateTime.Parse(item[1], CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind)
                .ToLocalTime()
                .ToString("yyyy'-'MM'-'dd'T'HH':'mm':'ss", CultureInfo.InvariantCulture);
            return copy;
        }

        private static string Serialise(string[] item) => JsonSerializer.Serialize(item, GoldenJson);

        private static string SourceFixtureDirectory()
        {
            var directory = new DirectoryInfo(AppContext.BaseDirectory);
            for (; directory != null; directory = directory.Parent)
            {
                var candidate = Path.Combine(directory.FullName, "tests", "fixtures", "vrchat-logs");
                if (Directory.Exists(candidate))
                    return candidate;
            }

            throw new DirectoryNotFoundException("No tests/fixtures/vrchat-logs above " + AppContext.BaseDirectory);
        }
    }
}
