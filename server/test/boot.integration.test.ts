/**
 * Boots `serve` with the module recorder and checks what it loaded. A shim
 * missing an export the server's closure gained, non-erasable TypeScript in
 * upstream, a browser global touched at import time, a store reaching the
 * view tree, or an undeclared npm dependency each pass every unit test and
 * fail here, as they would at a real boot.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import { compareDependencies } from '../scripts/check-deps.ts';
import {
    bootLogProblems,
    dependencyProblems,
    imageCopyProblems,
    settleThenStop,
    viewModuleProblems
} from './contract/boot-checks.ts';
import {
    prepareTemplateDatabase,
    repoRoot,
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
    SHARED_PACKAGES,
    type ModuleRecord
} from './harness/one-copy.ts';

/** Time after "Serving on" for work boot starts but does not await to fail. */
const SETTLE_MS = 2_000;

let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;
let records: ModuleRecord[];

function readJson(relative: string): any {
    return JSON.parse(readFileSync(path.join(repoRoot, relative), 'utf8'));
}

beforeAll(async () => {
    fake = await startFakeVRChat();
    template = await prepareTemplateDatabase(fake);
    const recordFile = path.join(template.scratch.dir, 'modules.jsonl');
    server = await startServer({
        template,
        preloads: [MODULE_RECORDER],
        env: { VRCX_MODULE_RECORD: recordFile }
    });
    await settleThenStop(server, SETTLE_MS);
    records = readRecords(recordFile);
});

afterAll(async () => {
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

describe('serve boots', () => {
    test('with no missing module or export, and no unhandled rejection', () => {
        expect(bootLogProblems(server.logs(), fake.offLoopback)).toEqual([]);
    });

    test('without loading upstream components or views', () => {
        expect(viewModuleProblems(records, path.join(repoRoot, 'vrcx-patched', 'src'))).toEqual([]);
    });

    // Why: the server image copies only some of the repository, so a module that imports from a
    // directory it leaves out boots here and fails in the container. Expected: every repository
    // file serve loads is one the Dockerfile's runtime stage copies.
    test('loading only files the server image copies', () => {
        const dockerfile = readFileSync(path.join(repoRoot, 'server', 'Dockerfile'), 'utf8');
        expect(imageCopyProblems(records, repoRoot, dockerfile)).toEqual([]);
    });

    test('importing only packages the server declares, at the versions the lockfile pins', () => {
        const lockfile = parse(readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8'));
        const serverManifest = readJson('server/package.json');
        expect(dependencyProblems(records, serverManifest, lockfile.importers.server)).toEqual([]);
        // The ranges too, as `check-deps` does in the image job.
        expect(compareDependencies(readJson('vrcx-patched/package.json'), serverManifest).problems).toEqual([]);
    });

    test('with one copy of each package it shares with upstream', () => {
        const found = assertOneCopy(records, SHARED_PACKAGES);
        expect([...found.keys()]).toEqual(SHARED_PACKAGES);
    });

    test("with one copy of each package its own or upstream's code imports", () => {
        const direct = directPackages(records);
        expect(direct).toEqual(expect.arrayContaining(['vue', 'pinia', 'ws']));
        expect(assertOneCopy(records, direct).size).toBe(direct.length);
    });

    test('with one copy of each package', () => {
        // The shared packages and those the server's or upstream's code imports: one directory each.
        const names = [...new Set([...SHARED_PACKAGES, ...directPackages(records)])];
        expect(assertOneCopy(records, names).size).toBe(names.length);
        // Every package in the closure: never twice at one version. Two versions of a dependency's own
        // dependency are allowed (`one-copy.ts`).
        expect(assertNoSplitCopies(records)).toBeGreaterThan(names.length);
    });
});
