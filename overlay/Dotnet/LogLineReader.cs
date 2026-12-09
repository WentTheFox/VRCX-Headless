using System;
using System.IO;
using System.Text;

namespace VRCX
{
    /// <summary>
    /// Fork-only. Reads a VRChat log line by line as StreamReader.ReadLine() does, and also knows the byte offset just
    /// after the last line it returned. StreamReader cannot say where a line ended: its stream position is wherever its
    /// buffer stopped. The desktop reader keeps that offset as its cursor, so a replay can restart exactly after the
    /// last line the server has, with no timestamps involved.
    /// </summary>
    public sealed class LogLineReader
    {
        private readonly Stream _stream;
        private readonly byte[] _buffer = new byte[65536];
        private readonly MemoryStream _line = new();
        private int _start;
        private int _end;
        private bool _checkPreamble;

        public LogLineReader(Stream stream)
        {
            _stream = stream;
            Position = stream.Position;
            _checkPreamble = Position == 0;
        }

        /// <summary>
        /// The byte offset in the file just after the last line returned, its line ending included. After ReadLine()
        /// returns null it is where reading should resume.
        /// </summary>
        public long Position { get; private set; }

        /// <summary>
        /// The byte offset at which the last line returned starts.
        /// </summary>
        public long LineStart { get; private set; }

        /// <summary>
        /// The next line without its ending, or null at the end of the file. A line ends at "\n", "\r\n" or a lone
        /// "\r", as for StreamReader. Unlike StreamReader, a last line with no ending yet is held back, with Position
        /// left at its start: VRChat may be writing it, and reading it now would cut it in two.
        /// </summary>
        public string ReadLine()
        {
            _line.SetLength(0);
            if (_start == _end && !Fill())
                return null;

            LineStart = Position;
            while (true)
            {
                if (_start == _end && !Fill())
                {
                    Position = LineStart;
                    return null;
                }

                var index = _buffer.AsSpan(_start, _end - _start).IndexOfAny((byte)'\n', (byte)'\r');
                if (index < 0)
                {
                    _line.Write(_buffer, _start, _end - _start);
                    Position += _end - _start;
                    _start = _end;
                    continue;
                }

                index += _start;
                _line.Write(_buffer, _start, index - _start);
                Position += index - _start + 1;
                _start = index + 1;
                if (_buffer[index] == '\r' && (_start < _end || Fill()) && _buffer[_start] == '\n')
                {
                    _start++;
                    Position++;
                }

                return Decode();
            }
        }

        private bool Fill()
        {
            _start = 0;
            _end = _stream.Read(_buffer, 0, _buffer.Length);
            if (_checkPreamble)
            {
                _checkPreamble = false;
                // StreamReader skips a UTF-8 byte order mark at the start of the file, so this does too.
                if (_end >= 3 && _buffer[0] == 0xEF && _buffer[1] == 0xBB && _buffer[2] == 0xBF)
                {
                    _start = 3;
                    Position += 3;
                }
            }

            return _start < _end;
        }

        private string Decode() => Encoding.UTF8.GetString(_line.GetBuffer(), 0, (int)_line.Length);
    }
}
