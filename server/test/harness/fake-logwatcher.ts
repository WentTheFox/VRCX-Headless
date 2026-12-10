/**
 * A scripted stand-in for the desktop's native `LogWatcher`
 * (`Dotnet/LogWatcher.cs`), for testing the device reader without VRChat's
 * log files or the .NET host.
 *
 * The test plays VRChat: `write()` appends parsed lines to "the log", and
 * `pass()` runs one pass of the watcher thread. The fake keeps the native
 * rules the reader depends on:
 *
 * - Nothing is read until `SetDateTill()` starts the watcher; a line at or before that time is skipped.
 * - Every line read goes into a list that `Get()` drains, at most 1,000 at a time. `Get()` runs a pass first, as the
 *   native one does.
 * - Lines read after the first pass also go into a queue that `GetLogLines()` drains, as JSON strings. The first pass
 *   after a start or a `Reset()` fills only the list.
 * - `Reset()` takes effect at the next pass: it clears the list and reads the whole log again from the `SetDateTill()`
 *   time, as a first pass. The queue is left alone, as in the native code; what it already holds is still delivered.
 * - `GetNotificationLog(since)` is stateless: every notification line at or after `since`.
 */

/** One parsed line, as the native code hands it out: `[fileName, dt, type, ...args]`. */
export type LogItem = string[];

/** The most `Get()` returns at once (`LogWatcher.cs`, `GetLocked`). */
export const GET_BATCH = 1000;

export type FakeLogWatcher = {
    // The native surface, with the native names.
    Get: () => Promise<LogItem[]>;
    GetLogLines: () => Promise<string[]>;
    SetDateTill: (date: string) => Promise<void>;
    Reset: () => Promise<void>;
    GetNotificationLog: (since: string) => Promise<LogItem[]>;

    /** VRChat writes lines to the log. They are read at the next pass. */
    write: (items: LogItem[]) => void;
    /** VRChat writes notification lines, which only `GetNotificationLog` reads. */
    writeNotifications: (items: LogItem[]) => void;
    /** One pass of the watcher thread. Does nothing until `SetDateTill()` has been called. */
    pass: () => void;
    /** What the fake holds, for assertions. */
    inspect: () => { list: number; queue: number; read: number; firstRun: boolean; started: boolean };
    /** Every native call made, in order, with its arguments. */
    calls: { method: string; args: unknown[] }[];
};

/**
 * A line's time in milliseconds. LogWatcher writes UTC with its zone,
 * `yyyy-MM-ddTHH:mm:ss.fffZ`; a time without one is refused, so a fixture
 * cannot send a format the desktop never does.
 */
export function itemTime(value: string): number {
    const time = /(?:Z|[+-]\d\d:?\d\d)$/.test(value) ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(time)) {
        throw new Error(`Not a log time: ${value}`);
    }
    return time;
}

/**
 * @param [options] `items` are written to the log before the first pass, as lines already on disk at start-up
 */
export function createFakeLogWatcher(options: { items?: LogItem[]; notifications?: LogItem[] } = {}): FakeLogWatcher {
    const log: LogItem[] = [...(options.items ?? [])];
    const notifications: LogItem[] = [...(options.notifications ?? [])];
    const list: LogItem[] = [];
    const queue: string[] = [];
    const calls: { method: string; args: unknown[] }[] = [];
    let read = 0;
    let firstRun = true;
    let resetPending = false;
    let started = false;
    let tillTime = Number.NEGATIVE_INFINITY;

    function pass() {
        if (resetPending) {
            resetPending = false;
            firstRun = true;
            read = 0;
            list.length = 0;
        }
        for (; read < log.length; read++) {
            const item = log[read];
            if (itemTime(item[1]) <= tillTime) {
                continue;
            }
            if (!firstRun) {
                queue.push(JSON.stringify(item));
            }
            list.push(item);
        }
        firstRun = false;
    }

    const record = (method: string, args: unknown[]) => calls.push({ method, args });

    return {
        async Get() {
            record('Get', []);
            // The native Get() runs a pass on the caller's thread whether or not the thread was started.
            pass();
            return list.splice(0, GET_BATCH);
        },
        async GetLogLines() {
            record('GetLogLines', []);
            return queue.splice(0);
        },
        async SetDateTill(date) {
            record('SetDateTill', [date]);
            tillTime = itemTime(date);
            started = true;
        },
        async Reset() {
            record('Reset', []);
            resetPending = true;
        },
        async GetNotificationLog(since) {
            record('GetNotificationLog', [since]);
            const sinceTime = itemTime(since);
            return notifications.filter((item) => itemTime(item[1]) >= sinceTime);
        },
        write(items) {
            log.push(...items);
        },
        writeNotifications(items) {
            notifications.push(...items);
        },
        pass() {
            if (started) {
                pass();
            }
        },
        inspect: () => ({ list: list.length, queue: queue.length, read, firstRun, started }),
        calls
    };
}
