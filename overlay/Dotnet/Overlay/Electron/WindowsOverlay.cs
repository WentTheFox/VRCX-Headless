using System;
using System.Runtime.InteropServices;

namespace VRCX
{
    /// <summary>
    /// Fork-only: rectangle copy out of the shared top-down BGRA frame, used to crop the wrist and HMD panels for
    /// the two-texture OpenGL upload on Windows.
    /// </summary>
    public static class FrameCrop
    {
        public static void Copy(byte[] frame, int frameWidth, int x, int y, int width, int height, byte[] destination)
        {
            var rowBytes = width * 4;
            for (var row = 0; row < height; row++)
                Buffer.BlockCopy(frame, ((y + row) * frameWidth + x) * 4, destination, row * rowBytes, rowBytes);
        }
    }

    /// <summary>Windows counters for <see cref="SystemMonitorElectron"/> (the Linux ones read /proc).</summary>
    public static class WindowsSystemTimes
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct FileTime
        {
            public uint Low;
            public uint High;

            public long Value => ((long)High << 32) | Low;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetSystemTimes(out FileTime idle, out FileTime kernel, out FileTime user);

        /// <summary>
        /// GetSystemTimes' kernel time already includes idle time, so busy time is kernel + user - idle and
        /// the total is kernel + user. Returns the same (total, idle) pair the Linux /proc/stat reader does.
        /// </summary>
        public static (long TotalTime, long IdleTime) ToTotalAndIdle(long idle, long kernel, long user)
        {
            return (kernel + user, idle);
        }

        public static (long TotalTime, long IdleTime)? Read()
        {
            if (!GetSystemTimes(out var idle, out var kernel, out var user))
                return null;

            return ToTotalAndIdle(idle.Value, kernel.Value, user.Value);
        }

        /// <summary>Milliseconds since boot, as the Linux reader gets from /proc/uptime.</summary>
        public static double UptimeMilliseconds() => Environment.TickCount64;
    }
}
