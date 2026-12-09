using System;
using System.Globalization;
using System.IO;
using System.Runtime.CompilerServices;

namespace VRCX
{
    /// <summary>
    /// Fork-only. Byte positions for LogWatcher's items, so the desktop reader can keep its cursor as a log file and
    /// the offset just after the last line the server has, and replay from exactly there. A time cannot name a line:
    /// the hour repeated when summer time ends and lines sharing a second break it, and lines skipped by time lose
    /// the context the lines before them give (a world join with no world name).
    /// </summary>
    public partial class LogWatcher
    {
        // Keyed by the item itself, so Get() and the reset in Update() need not know about positions: an item they
        // drop takes its position with it.
        private readonly ConditionalWeakTable<string[], StrongBox<long>> m_LogPositions = new();
        private string m_StartFileName;
        private long m_StartPosition;
        private LogLineReader m_LineReader;

        /// <summary>
        /// Replays from a position instead of a time: the lines of fileName that start at or after the byte offset
        /// position, then every file VRChat created after it. fileName is still parsed from its start, so the lines
        /// after position keep their context (the world name, the video errors already seen). Call Reset()
        /// afterwards to replay what was already read. SetDateTill() goes back to a time.
        /// </summary>
        public void SetPosition(string fileName, long position)
        {
            lock (m_UpdateLock)
            {
                m_StartFileName = fileName;
                m_StartPosition = position;
                tillDate = DateTime.MinValue;
                threadActive = true;
            }
        }

        /// <summary>
        /// Get(), with each item preceded by the byte offset just after the line it came from: [position, fileName,
        /// dt, type, ...]. SetPosition(fileName, position) resumes exactly after that item. An item that comes from
        /// no line (desktop-mode) has position -1.
        /// </summary>
        public string[][] GetWithPositions()
        {
            var items = Get();
            var result = new string[items.Length][];
            for (var i = 0; i < items.Length; i++)
            {
                var position = m_LogPositions.TryGetValue(items[i], out var box) ? box.Value : -1;
                result[i] = [position.ToString(CultureInfo.InvariantCulture), .. items[i]];
            }

            return result;
        }

        private void ClearStartPosition()
        {
            m_StartFileName = null;
            m_StartPosition = 0;
        }

        /// <summary>
        /// Files are in VRChat's creation order, as Update() sorts them. Their names hold local times, which repeat
        /// when summer time ends, so the names cannot order them. If the start file is gone, every file left is
        /// newer, since VRChat deletes its oldest logs.
        /// </summary>
        private bool IsBeforeStartFile(FileInfo[] fileInfos, FileInfo fileInfo)
        {
            if (m_StartFileName == null)
                return false;

            var start = Array.Find(fileInfos, candidate => candidate.Name == m_StartFileName);
            return start != null && fileInfo.CreationTimeUtc < start.CreationTimeUtc;
        }

        /// <summary>
        /// Called by AppendLog for every item. Returns false for an item from a line that starts before the start
        /// position: that line was parsed for its context only. Otherwise records the item's position.
        /// </summary>
        private bool RecordPosition(string[] item)
        {
            // desktop-mode is appended from another thread and comes from no line.
            if (item[0].Length == 0 || m_LineReader == null)
                return true;

            if (item[0] == m_StartFileName && m_LineReader.LineStart < m_StartPosition)
                return false;

            m_LogPositions.AddOrUpdate(item, new StrongBox<long>(m_LineReader.Position));
            return true;
        }
    }
}
