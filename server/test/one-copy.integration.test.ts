/**
 * Boots `serve` with the module recorder and checks that the server and
 * upstream's stores loaded one copy of `vue`, `pinia` and the other packages
 * they share. The server image runs the same check after a recorded boot
 * (`server-docker.yaml`, "Smoke-test the web client"), where a package
 * nested twice at one version is reported rather than failed (`one-copy.ts`).
 */
import path from 'node:path';

import { afterAll, beforeAll, expect, test } from 'vitest';

import {
    prepareTemplateDatabase,
    startFakeVRChat,
    startServer,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from './harness/index.ts';
import {
    assertNoSplitCopies,
    assertOneCopy,
    directPackages,
    MODULE_RECORDER,
    readRecords,
    SHARED_PACKAGES
} from './harness/one-copy.ts';

let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;
let recordFile: string;

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
    // Inside the template's scratch directory, so it goes when the template does.
    recordFile = path.join(template.scratch.dir, 'modules.jsonl');
    server = await startServer({
        template,
        preloads: [MODULE_RECORDER],
        env: { VRCX_MODULE_RECORD: recordFile }
    });
    await server.stop();
});

afterAll(async () => {
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

test('serve loads one copy of each package it shares with upstream', () => {
    const found = assertOneCopy(readRecords(recordFile), SHARED_PACKAGES);
    expect([...found.keys()]).toEqual(SHARED_PACKAGES);
});

test("serve loads one copy of each package its own or upstream's code imports", () => {
    const records = readRecords(recordFile);
    const direct = directPackages(records);
    expect(direct).toEqual(expect.arrayContaining(['vue', 'pinia', 'ws']));
    expect(assertOneCopy(records, direct).size).toBe(direct.length);
});

test('serve loads no package twice at one version', () => {
    expect(assertNoSplitCopies(readRecords(recordFile))).toBeGreaterThan(0);
});
