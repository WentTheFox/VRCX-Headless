// Fork-only (CLAUDE.md §5). Builds the `apply-update.vbs` that `scheduleWindowsInstallAfterUpdate()` (main.js)
// hands the install-then-relaunch chain to. Kept out of main.js so `server/test/windows-update-script.test.js`
// can run the real script against dummy executables.
//
// A VBScript run by wscript.exe instead of a .bat: it has no console window at all, and it checks processes
// through WMI. The previous batch used `tasklist | find` and `timeout`, which hang or abort when cmd.exe is
// launched detached without a console (the update stuck at "waiting for old process"). It can't be an
// Electron-as-Node helper either: the installer has to replace this very exe while the helper runs.

const DEFAULT_TIMINGS = Object.freeze({
    // Wait for the old process: `oldExitPolls` checks, `pollMs` apart, then kill it.
    oldExitPolls: 30,
    pollMs: 1000,
    killWaitMs: 2000,
    // Wait for update.exe / Uninstall* to be really gone after the installer returns.
    installerPolls: 120,
    // Pause after the installer is gone, before the first launch: the freshly written exe is still being scanned
    // and its first launches were seen to die silently (2026-11-30: attempts 1 and 2 left no trace, 3 worked).
    settleMs: 5000,
    // After starting the app, poll this long for its main process to appear; up to `relaunchAttempts` times.
    relaunchWaitMs: 15000,
    // A running app must still be running this long after we saw it, or it counts as having died.
    stableWaitMs: 8000,
    relaunchAttempts: 3
});

/** VBScript string literal. */
const q = (value) => `"${String(value).replace(/"/g, '""')}"`;

/** Body of a single-quoted WQL string literal: WQL escapes with a backslash (`''` is not an escape there). */
const wql = (value) => String(value).replace(/[\\']/g, '\\$&');

/**
 * @param {object} options
 * @param {number} options.pid PID of the old (exiting) app process
 * @param {string} options.exeName Image name of the app, e.g. `VRCX Headless.exe`
 * @param {string} options.execPath Full path of the app exe to relaunch
 * @param {string} options.updateExePath Full path of the downloaded installer
 * @param {string} options.logPath `apply-update.log`
 * @param {Partial<typeof DEFAULT_TIMINGS>} [options.timings] Overridable so tests don't wait minutes
 * @returns {string} The script text, CRLF line endings
 */
function buildWindowsUpdateScript({ pid, exeName, execPath, updateExePath, logPath, timings }) {
    const t = { ...DEFAULT_TIMINGS, ...timings };
    // Matching the name as well as the PID: Windows recycles PIDs, so once the old app is gone an unrelated
    // process can hold `pid`. A PID-only check would then wait out the full timeout and `taskkill` that process.
    const oldRunning = `Running("ProcessId = ${pid} And Name = '${wql(exeName)}'")`;
    const lines = [
        'Option Explicit',
        'Dim sh, fso, wmi, i, attempt',
        'Set sh = CreateObject("WScript.Shell")',
        'Set fso = CreateObject("Scripting.FileSystemObject")',
        // Backslashes doubled: in a plain JS string `\r` is a carriage return and `\c` is just `c`,
        // which silently produced `winmgmts:\.ootcimv2` and made wscript die before it logged.
        'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
        'Sub Log(text)',
        '  Dim f',
        `  Set f = fso.OpenTextFile(${q(logPath)}, 8, True)`,
        '  f.WriteLine "[" & Now & "] " & text',
        '  f.Close',
        'End Sub',
        // The app's main process only: Electron's GPU/renderer/utility helpers share the image name but carry
        // `--type=`. A lingering helper of the old app made "app is running" true with no app window (2026-11-30).
        `Function AppRunning()`,
        `  AppRunning = Running("Name = '${wql(exeName)}' And Not CommandLine LIKE '%--type=%'")`,
        'End Function',
        'Sub Describe()',
        '  Dim p, d',
        '  d = ""',
        `  For Each p In wmi.ExecQuery("SELECT ProcessId, ParentProcessId, CommandLine FROM Win32_Process WHERE Name = '${wql(exeName)}'")`,
        '    d = d & p.ProcessId & "<-" & p.ParentProcessId & " " & Left(p.CommandLine & "", 70) & "; "',
        '  Next',
        `  Log "processes named ${exeName.replace(/"/g, '')}: " & d`,
        'End Sub',
        'Function Running(clause)',
        '  Running = (wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE " & clause).Count > 0)',
        'End Function',
        `Log "scheduled, waiting for old process ${pid} to exit"`,
        // A fixed short wait raced a slow-exiting old process: the installer then stalled on its
        // "app is running" check, and the relaunch bounced off the old single-instance lock.
        `For i = 1 To ${t.oldExitPolls}`,
        `  If Not ${oldRunning} Then Exit For`,
        `  WScript.Sleep ${t.pollMs}`,
        'Next',
        `If ${oldRunning} Then`,
        `  Log "old process still alive after ${t.oldExitPolls} checks, killing it"`,
        // No /T: wscript was spawned by the old app, so it is in the old app's process tree and /T killed
        // this very script (2026-11-24 and 2026-11-29: the log ended at "killing it", no installer ran).
        `  sh.Run "taskkill /F /PID ${pid}", 0, True`,
        `  WScript.Sleep ${t.killWaitMs}`,
        'End If',
        'Log "running installer"',
        // A missing/unstartable installer must not end the script: the app still has to come back.
        'i = -1',
        'On Error Resume Next',
        `i = sh.Run(${q(q(updateExePath))}, 1, True)`,
        'If Err.Number <> 0 Then Log "installer failed to start: " & Err.Description',
        'On Error GoTo 0',
        'Log "installer exit code " & i',
        // The NSIS installer can hand its work to a child and return early, which made the
        // relaunch start a half-replaced app. Wait until the installer is really done.
        `For i = 1 To ${t.installerPolls}`,
        '  If Not (Running("Name = \'update.exe\'") Or Running("Name LIKE \'Uninstall%\'")) Then Exit For',
        `  WScript.Sleep ${t.pollMs}`,
        'Next',
        'Log "installer processes gone"',
        // The installer runs from update.exe in place, so nothing else removes it.
        // Left behind, the relaunched app's Update.Check() (Dotnet/Program.cs Init)
        // moves it to VRCX_Setup.exe and re-runs the installer, then Environment.Exit(0)s
        // before the app ever opens: the "installer ran twice, app never launched" bug.
        'On Error Resume Next',
        `fso.DeleteFile ${q(updateExePath)}, True`,
        'On Error GoTo 0',
        'Log "removed update.exe"',
        // The installer's own "run after finish" may already have started the app, so only
        // launch it when nothing is running; then check again, up to `relaunchAttempts` times.
        `WScript.Sleep ${t.settleMs}`,
        `For attempt = 1 To ${t.relaunchAttempts}`,
        '  If AppRunning() Then',
        // Seen running once is not enough: an instance that bounces off the single-instance lock or dies in
        // startup is gone seconds later, so check again before declaring success.
        `    WScript.Sleep ${t.stableWaitMs}`,
        '    If AppRunning() Then',
        '      Log "app is running"',
        '      Exit For',
        '    End If',
        '    Log "app exited again shortly after starting"',
        '  End If',
        '  Log "relaunch attempt " & attempt',
        '  On Error Resume Next',
        `  sh.Run ${q(q(execPath))}, 1, False`,
        '  If Err.Number <> 0 Then Log "launch failed: " & Err.Description',
        '  On Error GoTo 0',
        // Poll instead of one fixed wait, so a slow start is noticed as soon as the main process exists.
        `  For i = 1 To ${Math.max(1, Math.ceil(t.relaunchWaitMs / 500))}`,
        '    WScript.Sleep 500',
        '    If AppRunning() Then Exit For',
        '  Next',
        '  If Not AppRunning() Then Describe',
        'Next'
    ];
    return lines.join('\r\n');
}

module.exports = { buildWindowsUpdateScript, DEFAULT_TIMINGS };
