/**
 * The agent's single-instance control record: reading/writing/removing it and
 * probing/forwarding to an already-running agent over its loopback bridge.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    controlFilePath,
    pidIsAlive,
    readControlRecord,
    removeControlRecord,
    requestExistingAgent,
    writeControlRecord
} from '../../../client-desktop/agent/control.ts';

let roots: string[] = [];
afterEach(() => {
    for (const root of roots) {
        fs.rmSync(root, { recursive: true, force: true });
    }
    roots = [];
});

function tempData() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-control-'));
    roots.push(root);
    const dataPath = path.join(root, 'nested', 'VRCX');
    return { root, dataPath };
}

describe('the agent control record', () => {
    it('writes a 0600 record, reads it back and removes only its own process entry', () => {
        const { dataPath } = tempData();
        expect(controlFilePath(dataPath)).toBe(path.join(dataPath, 'agent-control.json'));
        expect(readControlRecord(dataPath)).toBeNull();

        writeControlRecord(dataPath, { pid: process.pid, port: 38450, token: 'secret', updatedAt: 42 });
        expect(readControlRecord(dataPath)).toEqual({
            pid: process.pid,
            port: 38450,
            token: 'secret',
            updatedAt: 42
        });
        expect(process.platform === 'win32' || (fs.statSync(controlFilePath(dataPath)).mode & 0o777) === 0o600).toBe(
            true
        );

        // A record owned by another live agent is left alone.
        removeControlRecord(dataPath, process.pid + 1);
        expect(readControlRecord(dataPath)).not.toBeNull();
        removeControlRecord(dataPath);
        expect(readControlRecord(dataPath)).toBeNull();
        // Removing when already gone is harmless.
        removeControlRecord(dataPath);
    });

    it('treats malformed, partial or unreadable records as absent', () => {
        const { dataPath } = tempData();
        fs.mkdirSync(dataPath, { recursive: true });
        const file = controlFilePath(dataPath);
        for (const content of ['not json', 'null', '{}', '{"pid":1,"port":"x","token":"t"}', '{"pid":1,"port":2}']) {
            fs.writeFileSync(file, content);
            expect(readControlRecord(dataPath)).toBeNull();
        }
        // A directory in place of the file is unreadable: still null, no throw.
        fs.rmSync(file, { force: true });
        fs.mkdirSync(file);
        expect(readControlRecord(dataPath)).toBeNull();
        expect(() => removeControlRecord(dataPath)).not.toThrow();
    });

    it('checks whether a pid is alive', () => {
        expect(pidIsAlive(process.pid)).toBe(true);
        expect(pidIsAlive(0)).toBe(false);
        expect(pidIsAlive(-1)).toBe(false);
        expect(pidIsAlive(Number.NaN)).toBe(false);
        expect(pidIsAlive(2 ** 30)).toBe(false);
    });

    it('probes the running agent, forwards a launch command and returns its origin and tokenized URLs', async () => {
        const { dataPath } = tempData();
        expect(await requestExistingAgent(dataPath)).toBeNull();

        writeControlRecord(dataPath, { pid: process.pid, port: 12345, token: 'tok/en', updatedAt: Date.now() });
        const calls: { url: string; init: any }[] = [];
        const fetchMock = vi.fn(async (url: string, init?: any) => {
            calls.push({ url, init });
            return { ok: true } as Response;
        });

        const result = await requestExistingAgent(dataPath, {
            command: 'vrchat://launch?world=wrld',
            fetch: fetchMock as any
        });
        expect(result).toEqual({
            origin: 'http://127.0.0.1:12345',
            appUrl: 'http://127.0.0.1:12345/?token=tok%2Fen',
            setupUrl: 'http://127.0.0.1:12345/setup/?token=tok%2Fen'
        });
        expect(calls).toHaveLength(2);
        expect(calls[0].url).toBe('http://127.0.0.1:12345/__agent/health');
        expect(calls[0].init.headers).toEqual({ Cookie: 'vrcx_agent=tok%2Fen' });
        expect(calls[1]).toMatchObject({
            url: 'http://127.0.0.1:12345/__agent/launch',
            init: {
                method: 'POST',
                headers: {
                    Cookie: 'vrcx_agent=tok%2Fen',
                    Origin: 'http://127.0.0.1:12345',
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ command: 'vrchat://launch?world=wrld' })
            }
        });

        // An unhealthy answer or a refused connection means no reusable agent.
        expect(
            await requestExistingAgent(dataPath, {
                fetch: (async () => ({ ok: false }) as Response) as any
            })
        ).toBeNull();
        expect(
            await requestExistingAgent(dataPath, {
                fetch: (async () => {
                    throw new Error('down');
                }) as any
            })
        ).toBeNull();

        // A failed launch POST still opens the UI.
        const failingLaunch = vi.fn(async (url: string) => {
            if (url.endsWith('/__agent/launch')) {
                throw new Error('lost');
            }
            return { ok: true } as Response;
        });
        expect(await requestExistingAgent(dataPath, { command: 'open', fetch: failingLaunch as any })).not.toBeNull();

        // A dead pid's stale record is ignored without any request.
        writeControlRecord(dataPath, { pid: 2 ** 30, port: 12345, token: 'stale', updatedAt: Date.now() });
        const notCalled = vi.fn();
        expect(await requestExistingAgent(dataPath, { fetch: notCalled as any })).toBeNull();
        expect(notCalled).not.toHaveBeenCalled();
    });
});
