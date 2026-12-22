import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// src-electron/windowsUpdateScript.js is CommonJS and shared with the Electron main process
const require = createRequire(import.meta.url);
const { buildWindowsUpdateScript, DEFAULT_TIMINGS } = require('../../vrcx-patched/src-electron/windowsUpdateScript.js');

const baseOptions = {
    pid: 4242,
    exeName: 'VRCX Headless.exe',
    execPath: 'C:\\Users\\me\\AppData\\Local\\Programs\\VRCX Headless\\VRCX Headless.exe',
    updateExePath: 'C:\\Users\\me\\AppData\\Roaming\\VRCX\\update.exe',
    logPath: 'C:\\Users\\me\\AppData\\Roaming\\VRCX\\apply-update.log'
};

describe('buildWindowsUpdateScript (text)', () => {
    const script = buildWindowsUpdateScript(baseOptions);

    it('uses CRLF line endings, which wscript requires', () => {
        expect(script).toContain('\r\n');
        expect(script.replace(/\r\n/g, '')).not.toContain('\n');
    });

    it('keeps the WMI moniker backslashes intact (regression: winmgmts:\\.ootcimv2)', () => {
        expect(script).toContain('GetObject("winmgmts:\\\\.\\root\\cimv2")');
    });

    it('waits for the old process by PID and image name, so a recycled PID is not taken for it', () => {
        expect(script).toContain(`Running("ProcessId = 4242 And Name = 'VRCX Headless.exe'")`);
        expect(script).not.toMatch(/Running\("ProcessId = 4242"\)/);
    });

    it('quotes paths for sh.Run and the log/delete calls', () => {
        expect(script).toContain(`sh.Run("""${baseOptions.updateExePath}""", 1, True)`);
        expect(script).toContain(`sh.Run """${baseOptions.execPath}""", 1, False`);
        expect(script).toContain(`fso.DeleteFile "${baseOptions.updateExePath}", True`);
        expect(script).toContain(`fso.OpenTextFile("${baseOptions.logPath}", 8, True)`);
    });

    it('backslash-escapes apostrophes in WQL image names', () => {
        const odd = buildWindowsUpdateScript({ ...baseOptions, exeName: "Fox's VRCX.exe" });
        expect(odd).toContain("Name = 'Fox\\'s VRCX.exe'");
    });

    it('ignores the installer exit code (the NSIS installer does not reliably return 0)', () => {
        expect(script).toContain('Log "installer exit code " & i');
        expect(script).not.toMatch(/If i (=|<>|>)/);
    });

    it('deletes update.exe before relaunching, or the next start re-runs the installer', () => {
        expect(script.indexOf('fso.DeleteFile')).toBeGreaterThan(script.indexOf('Log "installer processes gone"'));
        expect(script.indexOf('fso.DeleteFile')).toBeLessThan(script.indexOf('relaunch attempt'));
    });

    it('applies the default timings, and lets tests shorten them', () => {
        expect(script).toContain(`For i = 1 To ${DEFAULT_TIMINGS.oldExitPolls}`);
        expect(script).toContain(`For i = 1 To ${Math.ceil(DEFAULT_TIMINGS.relaunchWaitMs / 500)}`);
        const fast = buildWindowsUpdateScript({ ...baseOptions, timings: { pollMs: 50, relaunchAttempts: 2 } });
        expect(fast).toContain('WScript.Sleep 50');
        expect(fast).toContain('For attempt = 1 To 2');
    });
});

// ---------------------------------------------------------------------------------------------------------
// Runs the generated script with wscript.exe against dummy executables. Windows only (wscript, WMI, csc.exe).
// ---------------------------------------------------------------------------------------------------------

const CSC = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const canRunReal = process.platform === 'win32' && fs.existsSync(CSC);

// One program, many names. Behaviour comes from `<exe>.cfg` ("sleep=<ms>", "exit=<code>"); every start
// appends a line to `<exe>.ran`, so a test can count how often the script launched it.
const DUMMY_SOURCE = `
using System; using System.IO; using System.Reflection; using System.Threading;
class P {
    static int Main() {
        string exe = Assembly.GetEntryAssembly().Location;
        File.AppendAllText(exe + ".ran", DateTime.Now.ToString("o") + "\\n");
        int sleep = 0, code = 0;
        if (File.Exists(exe + ".cfg")) {
            foreach (string line in File.ReadAllLines(exe + ".cfg")) {
                string[] kv = line.Split('=');
                if (kv[0] == "sleep") sleep = int.Parse(kv[1]);
                if (kv[0] == "exit") code = int.Parse(kv[1]);
            }
        }
        Thread.Sleep(sleep);
        return code;
    }
}`;

// Short sleeps, so a run takes seconds. Every wait that ends as soon as its condition holds gets a generous
// limit, so a loaded machine is slow rather than wrong; a test of what happens when a limit runs out sets that
// limit short itself.
const FAST = {
    pollMs: 200,
    killWaitMs: 300,
    oldExitPolls: 150,
    installerPolls: 150,
    settleMs: 0,
    relaunchWaitMs: 20_000,
    stableWaitMs: 300,
    relaunchAttempts: 3
};

// Each run's dummies get their own image names. The script finds the app by image name, and the clean-up kills
// by image name, so two runs of this file at once (the pre-push hook in several worktrees) would otherwise see
// and kill each other's processes.
const RUN_TAG = `${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

/** Resolves once `condition()` holds; throws after `timeoutMs`. */
async function waitUntil(condition: () => boolean, what: string, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) {
            throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
        }
        await new Promise((r) => setTimeout(r, 50));
    }
}

describe.skipIf(!canRunReal)('apply-update.vbs against dummy executables (Windows)', { timeout: 60_000 }, () => {
    let root;
    let dummyExe;
    const spawnedNames = new Set<string>();
    const spawnedPids = [];

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-update-test-'));
        const src = path.join(root, 'dummy.cs');
        dummyExe = path.join(root, 'dummy.exe');
        fs.writeFileSync(src, DUMMY_SOURCE);
        execFileSync(CSC, ['/nologo', '/target:winexe', `/out:${dummyExe}`, src], { stdio: 'pipe' });
        // The describe-level timeout covers tests only; hooks have their own 10s default, which a cold
        // CI runner's first csc run exceeds (v5 vitest, 2026-11-23).
    }, 120_000);

    afterEach(() => {
        for (const pid of spawnedPids.splice(0)) {
            try {
                process.kill(pid);
            } catch {
                // already gone
            }
        }
        for (const name of spawnedNames) {
            try {
                execFileSync('taskkill', ['/F', '/IM', name], { stdio: 'ignore', windowsHide: true });
            } catch {
                // none running
            }
        }
        spawnedNames.clear();
    });

    afterAll(() => {
        if (root) {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    /**
     * A dummy exe under `dir`, configured by `cfg`. Named `name` plus this run's tag, except `update.exe`, the
     * name the script waits on; installers are left to exit by themselves, never killed by name.
     */
    function makeExe(dir, name, cfg: Record<string, string | number> = {}) {
        fs.mkdirSync(dir, { recursive: true });
        const unique = name === 'update.exe' ? name : name.replace(/\.exe$/, ` ${RUN_TAG}.exe`);
        const file = path.join(dir, unique);
        fs.copyFileSync(dummyExe, file);
        fs.writeFileSync(
            `${file}.cfg`,
            Object.entries(cfg)
                .map(([k, v]) => `${k}=${v}`)
                .join('\n')
        );
        if (unique !== 'update.exe') {
            spawnedNames.add(unique);
        }
        return file;
    }

    // Resolves once the process has really started (it has written its `.ran` line and read its `.cfg`).
    async function start(file) {
        const before = runs(file);
        const child = spawn(file, [], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        spawnedPids.push(child.pid);
        await waitUntil(() => runs(file) > before, `${path.basename(file)} to start`);
        expect(runs(file)).toBe(before + 1);
        return child.pid;
    }

    const alive = (pid) => {
        try {
            process.kill(pid, 0);
            return true;
        } catch {
            return false;
        }
    };

    const runs = (file) =>
        fs.existsSync(`${file}.ran`) ? fs.readFileSync(`${file}.ran`, 'utf8').trim().split('\n').length : 0;

    function runScript(scriptOptions) {
        const scriptPath = path.join(scriptOptions.dir, 'apply-update.vbs');
        const logPath = path.join(scriptOptions.dir, 'apply-update.log');
        fs.writeFileSync(
            scriptPath,
            buildWindowsUpdateScript({ ...scriptOptions, logPath, timings: { ...FAST, ...scriptOptions.timings } })
        );
        return new Promise((resolve, reject) => {
            const child = spawn('wscript.exe', ['//B', '//Nologo', scriptPath], { stdio: 'ignore', windowsHide: true });
            const readLog = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '');
            const timer = setTimeout(() => {
                child.kill();
                reject(new Error(`wscript did not finish; log:\n${readLog()}`));
            }, 60_000);
            child.on('exit', () => {
                clearTimeout(timer);
                resolve(readLog());
            });
        });
    }

    const lines = (log) =>
        log
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => l.replace(/^\[[^\]]*\] /, ''));

    async function setup(appName, { oldCfg = { sleep: 1500 }, installerCfg = {} } = {}) {
        // Directory name has a space and an apostrophe, like a real "C:\Users\Some User's Name" path.
        const base = path.join(root, `case ${Math.random().toString(36).slice(2, 8)}'s dir`);
        const app = makeExe(path.join(base, 'app'), appName, oldCfg);
        const updateExe = makeExe(base, 'update.exe', installerCfg);
        const oldPid = await start(app);
        // The relaunched app should stay up, unlike the old one that is meant to exit.
        // The dummy may still hold its .cfg open just after logging its start, so retry on EBUSY/EPERM.
        const deadline = Date.now() + 30_000;
        for (;;) {
            try {
                fs.writeFileSync(`${app}.cfg`, 'sleep=30000');
                break;
            } catch (e) {
                if (Date.now() > deadline || !['EBUSY', 'EPERM'].includes(e.code)) throw e;
                await new Promise((r) => setTimeout(r, 50));
            }
        }
        fs.rmSync(`${app}.ran`);
        return { base, app, updateExe, oldPid, appName: path.basename(app) };
    }

    const opts = (c) => ({
        dir: c.base,
        pid: c.oldPid,
        exeName: c.appName,
        execPath: c.app,
        updateExePath: c.updateExe
    });

    it('waits for the old app, runs the installer, removes update.exe and relaunches once', async () => {
        const c = await setup("VRCX Dummy 'one'.exe");
        const log = lines(await runScript(opts(c)));

        expect(log).toEqual([
            `scheduled, waiting for old process ${c.oldPid} to exit`,
            'running installer',
            'installer exit code 0',
            'installer processes gone',
            'removed update.exe',
            'relaunch attempt 1',
            'app is running'
        ]);
        expect(runs(c.updateExe)).toBe(1);
        expect(fs.existsSync(c.updateExe)).toBe(false);
        expect(runs(c.app)).toBe(1);
        expect(alive(c.oldPid)).toBe(false);
    });

    it('still relaunches when the installer returns a non-zero exit code', async () => {
        const c = await setup('vrcx-dummy-two.exe', { installerCfg: { exit: 1 } });
        const log = lines(await runScript(opts(c)));

        expect(log).toContain('installer exit code 1');
        expect(log).toContain('relaunch attempt 1');
        expect(runs(c.app)).toBe(1);
    });

    it('waits for a slow installer before deleting it and relaunching', async () => {
        const c = await setup('vrcx-dummy-three.exe', { installerCfg: { sleep: 1200 } });
        const startedAt = Date.now();
        const log = lines(await runScript(opts(c)));

        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1200);
        expect(log.indexOf('installer processes gone')).toBeLessThan(log.indexOf('relaunch attempt 1'));
        expect(fs.existsSync(c.updateExe)).toBe(false);
        expect(runs(c.app)).toBe(1);
    });

    it('kills an old app that never exits, then carries on', async () => {
        const c = await setup('vrcx-dummy-four.exe', { oldCfg: { sleep: 60000 } });
        const log = lines(await runScript({ ...opts(c), timings: { oldExitPolls: 10 } }));

        expect(log[1]).toMatch(/^old process still alive after 10 checks, killing it$/);
        // taskkill returns before the process is fully gone.
        await waitUntil(() => !alive(c.oldPid), 'the old app to be gone');
        expect(log).toContain('running installer');
        expect(runs(c.app)).toBe(1);
    });

    it('does not wait for, or kill, an unrelated process that took over the old PID', async () => {
        const c = await setup('vrcx-dummy-five.exe', { oldCfg: { sleep: 100 } });
        // The old app is gone; some other program now holds its PID. Simulated by pointing the script at a
        // live process with a different image name.
        const stranger = makeExe(path.join(c.base, 'stranger'), 'vrcx-dummy-stranger.exe', { sleep: 60000 });
        const strangerPid = await start(stranger);

        const startedAt = Date.now();
        const log = lines(await runScript({ ...opts(c), pid: strangerPid }));

        expect(log.join('\n')).not.toContain('killing it');
        // Waiting on the stranger would take the whole window (30 s) before killing it.
        expect(Date.now() - startedAt).toBeLessThan(FAST.oldExitPolls * FAST.pollMs);
        expect(alive(strangerPid)).toBe(true);
        expect(log).toContain('running installer');
        expect(runs(c.app)).toBe(1);
    });

    it('does not launch a second copy when the installer already started the app', async () => {
        const c = await setup('vrcx-dummy-six.exe', { oldCfg: { sleep: 100 } });
        // Stands in for the installer's own "run after finish".
        const already = await start(c.app);
        const log = lines(await runScript(opts(c)));

        expect(log).toContain('app is running');
        expect(log.join('\n')).not.toContain('relaunch attempt');
        expect(runs(c.app)).toBe(1);
        expect(alive(already)).toBe(true);
    });

    it('retries the relaunch when the app dies right after starting, and gives up after the last attempt', async () => {
        const c = await setup('vrcx-dummy-seven.exe', { oldCfg: { sleep: 100 } });
        fs.writeFileSync(`${c.app}.cfg`, 'sleep=0');
        // A short window to see each launch, and a long stable wait, so a launch still exiting under load is
        // gone by the second look rather than counted as running.
        const log = lines(await runScript({ ...opts(c), timings: { relaunchWaitMs: 600, stableWaitMs: 3000 } }));

        expect(log.filter((l) => l.startsWith('relaunch attempt'))).toEqual([
            'relaunch attempt 1',
            'relaunch attempt 2',
            'relaunch attempt 3'
        ]);
        expect(runs(c.app)).toBe(3);
    });

    it('does not use taskkill /T, which would kill the script itself (it is in the old app tree)', () => {
        const script = buildWindowsUpdateScript(baseOptions);
        expect(script).toContain('taskkill /F /PID');
        expect(script).not.toContain('/T /PID');
    });

    it('counts only the main process as the app, not Electron --type= helpers', () => {
        const script = buildWindowsUpdateScript(baseOptions);
        expect(script).toContain("Not CommandLine LIKE '%--type=%'");
    });

    it('proceeds when the installer removed update.exe itself', async () => {
        const c = await setup('vrcx-dummy-eight.exe', { oldCfg: { sleep: 100 } });
        fs.rmSync(c.updateExe);
        const log = lines(await runScript(opts(c)));

        // sh.Run on a missing file fails; the script must still reach the relaunch step.
        expect(log.some((l) => l.startsWith('installer failed to start'))).toBe(true);
        expect(log).toContain('removed update.exe');
        expect(runs(c.app)).toBe(1);
    });
});
