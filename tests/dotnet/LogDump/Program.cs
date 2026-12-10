using System;
using System.IO;
using System.Text;
using System.Text.Json;

namespace VRCX.LogDump
{
    public static class LogDumpMain
    {
        public static int Main(string[] args)
        {
            if (args.Length != 3)
            {
                Console.Error.WriteLine("Usage: LogDump <logDir> <sinceIso> <out.jsonl>");
                return 2;
            }

            if (!Directory.Exists(args[0]))
            {
                Console.Error.WriteLine("No such log directory: " + args[0]);
                return 2;
            }

            Program.AppApiInstance.LogDirectory = args[0];
            var watcher = new LogWatcher();
            // Init() starts the watcher thread and Exit() ends it, so only Get() below reads the files.
            watcher.Init();
            watcher.Exit();
            watcher.SetDateTill(args[1]);

            var count = 0;
            using var writer = new StreamWriter(args[2], false, new UTF8Encoding(false)) { NewLine = "\n" };
            while (true)
            {
                // Get() hands out at most 1,000 items at a time.
                var items = watcher.Get();
                if (items.Length == 0)
                    break;

                foreach (var item in items)
                    writer.WriteLine(JsonSerializer.Serialize(item));
                count += items.Length;
            }

            Console.WriteLine($"{count} items written to {args[2]}");
            return 0;
        }
    }
}
