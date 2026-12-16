/**
 * The agent's single-instance control record: the loopback port and per-run
 * token of the running agent, written to `<VRCX data>/agent-control.json`
 * with mode 0600 while it listens and removed on a clean shutdown. A second
 * launch (a desktop icon click, a `vrcx://` deep link or a login autostart)
 * reads it to open the existing UI and forward a launch command instead of
 * starting a second agent.
 */
import fs from 'node:fs';
import path from 'node:path';

export type AgentControlRecord = {
    pid: number;
    port: number;
    token: string;
    updatedAt: number;
};

export function controlFilePath(dataPath: string): string {
    return path.join(dataPath, 'agent-control.json');
}

export function readControlRecord(dataPath: string): AgentControlRecord | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(controlFilePath(dataPath), 'utf8'));
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            typeof parsed.port !== 'number' ||
            typeof parsed.token !== 'string' ||
            typeof parsed.pid !== 'number'
        ) {
            return null;
        }
        return parsed as AgentControlRecord;
    } catch {
        return null;
    }
}

export function writeControlRecord(dataPath: string, record: AgentControlRecord) {
    fs.mkdirSync(dataPath, { recursive: true });
    const file = controlFilePath(dataPath);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporary, file);
    try {
        fs.chmodSync(file, 0o600);
    } catch {
        // Best effort on filesystems without Unix modes.
    }
}

export function removeControlRecord(dataPath: string, pid = process.pid) {
    const file = controlFilePath(dataPath);
    try {
        const current = readControlRecord(dataPath);
        if (current && current.pid !== pid) {
            return;
        }
        fs.rmSync(file, { force: true });
    } catch {
        // Already gone.
    }
}

export function pidIsAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

export async function requestExistingAgent(
    dataPath: string,
    options: { command?: string; fetch?: typeof fetch } = {}
): Promise<{ origin: string; appUrl: string; setupUrl: string } | null> {
    const record = readControlRecord(dataPath);
    if (!record || !pidIsAlive(record.pid)) {
        return null;
    }
    const fetchImpl = options.fetch ?? fetch;
    const origin = `http://127.0.0.1:${record.port}`;
    const headers = { Cookie: `vrcx_agent=${encodeURIComponent(record.token)}`, Origin: origin };
    try {
        const health = await fetchImpl(`${origin}/__agent/health`, {
            headers: { Cookie: headers.Cookie },
            signal: AbortSignal.timeout(1500)
        });
        if (!health.ok) {
            return null;
        }
    } catch {
        return null;
    }
    if (options.command) {
        try {
            await fetchImpl(`${origin}/__agent/launch`, {
                method: 'POST',
                headers: { ...headers, 'Content-Type': 'application/json' },
                body: JSON.stringify({ command: options.command }),
                signal: AbortSignal.timeout(1500)
            });
        } catch {
            // The UI still opens; only the deep-link action is lost.
        }
    }
    return {
        origin,
        appUrl: `${origin}/?token=${encodeURIComponent(record.token)}`,
        setupUrl: `${origin}/setup/?token=${encodeURIComponent(record.token)}`
    };
}
