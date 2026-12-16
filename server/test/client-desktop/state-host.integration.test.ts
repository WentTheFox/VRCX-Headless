/**
 * The no-tab state host end to end: a real server under test (fake VRChat),
 * the loopback bridge over an agent session, and the state host child
 * process running upstream's store graph. The state host must sign in through
 * the server RPCs and feed the VR overlay through native interop without any
 * browser renderer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createBridgeBackend } from '../../../client-desktop/agent/bridge-backend.ts';
import { startAgentBridge } from '../../../client-desktop/agent/bridge.ts';
import { AgentServerSession } from '../../../client-desktop/agent/server-session.ts';
import { startStateHost } from '../../../client-desktop/agent/state-host-process.ts';
import { generateTotpCode } from '../../src/totp.ts';
import { prepareTemplateDatabase, startFakeVRChat, startServer, waitFor } from '../harness/index.ts';

let cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
    for (const cleanup of cleanups.toReversed()) {
        await cleanup();
    }
    cleanups = [];
});

describe('the headless state host', () => {
    it('runs the desktop store graph against a real server and feeds the native overlay', async () => {
        const fake = await startFakeVRChat();
        cleanups.push(() => fake.close());
        const template = await prepareTemplateDatabase(fake);
        cleanups.push(() => template.scratch.remove());
        const server = await startServer({ template });
        cleanups.push(async () => {
            await server.stop();
        });
        cleanups.push(() => server.scratch.remove());

        const loginResponse = await fetch(`${server.origin}/api/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: generateTotpCode(server.totpSecret) })
        });
        const login = await loginResponse.json();
        expect(loginResponse.status).toBe(200);
        const token = login.token as string;

        const values = new Map<string, string>([
            ['VRCX_Servers', JSON.stringify([{ url: server.origin, token, isDefault: true }])]
        ]);
        const storage = {
            Get: (key: string) => values.get(key) ?? '',
            Set: (key: string, value: string) => void values.set(key, value),
            Save() {}
        };
        const session = new AgentServerSession({ storage, appVersion: '20261114.10.2' });
        cleanups.push(() => session.stop());
        const connected = await session.connectDefaultServer();
        expect(connected.ok).toBe(true);

        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vrcx-state-host-'));
        cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
        const dataPath = path.join(root, 'VRCX');
        fs.mkdirSync(dataPath, { recursive: true });
        const staticRoot = path.join(root, 'html');
        fs.mkdirSync(staticRoot, { recursive: true });
        fs.writeFileSync(path.join(staticRoot, 'index.html'), '<html><head></head><body></body></html>');

        const overlayCalls: { key: string; payload: string }[] = [];
        let gameRunningChecks = 0;
        let isGameRunning = false;
        const native: any = {
            interopApi: {
                callMethod(className: string, methodName: string, args: unknown[]) {
                    if (className === 'AppApiElectron') {
                        if (methodName === 'ExecuteVrOverlayFunction') {
                            overlayCalls.push({ key: String(args[0]), payload: String(args[1]) });
                            return Promise.resolve();
                        }
                        if (methodName === 'GetVersion') {
                            return 'VRCX Headless 20261114.10.2';
                        }
                        if (methodName === 'IsGameRunning') {
                            gameRunningChecks += 1;
                            return isGameRunning;
                        }
                        if (methodName === 'IsSteamVRRunning') {
                            return false;
                        }
                        if (methodName === 'HasVRChatRegistryFolder') {
                            return false;
                        }
                        if (methodName === 'GetClipboard') {
                            return '';
                        }
                        if (methodName === 'ReadConfigFile') {
                            return '';
                        }
                    }
                    if (className === 'VRCXStorage') {
                        if (methodName === 'Get') {
                            return values.get(String(args[0])) ?? '';
                        }
                        if (methodName === 'Set') {
                            values.set(String(args[0]), String(args[1]));
                            return undefined;
                        }
                        if (methodName === 'Save') {
                            return undefined;
                        }
                    }
                    return undefined;
                }
            }
        };

        const backend = createBridgeBackend({
            session,
            native,
            storage,
            dataPath,
            caPath: path.join(dataPath, 'custom-ca.pem'),
            log: (message, detail) => console.error(message, detail)
        });
        const bridge = await startAgentBridge({
            backend,
            staticRoot,
            setupRoot: root,
            vrcxRoot: root,
            port: 0,
            token: 'state-host-token'
        });
        cleanups.push(() => bridge.close());

        const stateHost = startStateHost({
            origin: bridge.origin,
            token: bridge.token,
            log: (message, detail) => console.error(message, detail)
        });
        cleanups.push(() => stateHost.stop());

        await waitFor(() => overlayCalls.some((call) => call.key === 'configUpdate'), 90_000);
        const configCall = overlayCalls.find((call) => call.key === 'configUpdate');
        if (!configCall) {
            throw new Error('The state host did not send a configUpdate overlay payload');
        }
        expect(JSON.parse(configCall.payload)).toMatchObject({ appLanguage: 'en' });
        await waitFor(() => gameRunningChecks > 0, 30_000);
        expect(isGameRunning).toBe(false);
    }, 180_000);
});
