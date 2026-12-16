using System;
using Xunit;

namespace VRCX.Tests
{
    public class OverlayFrameTests
    {
        [Fact]
        public void SystemTimes_total_is_kernel_plus_user_because_kernel_includes_idle()
        {
            var (total, idle) = WindowsSystemTimes.ToTotalAndIdle(idle: 100, kernel: 300, user: 200);
            Assert.Equal(500, total);
            Assert.Equal(100, idle);
        }

        [Fact]
        public void SystemTimes_uptime_is_positive_and_in_milliseconds()
        {
            Assert.True(WindowsSystemTimes.UptimeMilliseconds() > 0);
        }

        [WindowsFact]
        public void SystemTimes_read_returns_a_sane_cpu_snapshot_on_windows()
        {
            var times = WindowsSystemTimes.Read();
            Assert.NotNull(times);
            Assert.True(times.Value.TotalTime > 0);
            Assert.InRange(times.Value.IdleTime, 0, times.Value.TotalTime);
        }

        [Fact]
        public void FrameCrop_CopiesRectangleRowByRow()
        {
            const int w = 4, h = 4;
            var frame = new byte[w * h * 4];
            for (var i = 0; i < frame.Length; i++) frame[i] = (byte)i;

            var dest = new byte[2 * 2 * 4];
            FrameCrop.Copy(frame, w, 1, 2, 2, 2, dest);

            // rows 2..3, columns 1..2
            Assert.Equal(frame[(2 * w + 1) * 4], dest[0]);
            Assert.Equal(frame[(2 * w + 2) * 4 + 3], dest[7]);
            Assert.Equal(frame[(3 * w + 1) * 4], dest[8]);
            Assert.Equal(frame[(3 * w + 2) * 4 + 3], dest[15]);
        }
    }
}
