import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assertScratch, harnessEnv, makeScratchDir, type ScratchDir } from './launcher.ts';

describe('the launcher refuses anything but a scratch database', () => {
    let scratch: ScratchDir;
    let outside: string;

    beforeEach(() => {
        scratch = makeScratchDir();
        outside = mkdtempSync(path.join(os.tmpdir(), 'vrcx-harness-outside-'));
    });

    afterEach(() => {
        scratch.remove();
        rmSync(outside, { recursive: true, force: true });
    });

    const env = (overrides: NodeJS.ProcessEnv) => ({
        VRCX_DATABASE: scratch.databasePath,
        VRCX_DATA_DIR: scratch.dataDir,
        ...overrides
    });

    it('accepts a database and data directory inside the scratch directory', () => {
        expect(() => assertScratch(env({}), scratch.dir)).not.toThrow();
    });

    it('refuses a database outside it', () => {
        expect(() => assertScratch(env({ VRCX_DATABASE: path.join(outside, 'VRCX.sqlite3') }), scratch.dir)).toThrow(
            /VRCX_DATABASE .* is not inside/
        );
    });

    it('refuses a database reached through ..', () => {
        const escaped = path.join(scratch.dataDir, '..', '..', path.basename(outside), 'VRCX.sqlite3');
        expect(() => assertScratch(env({ VRCX_DATABASE: escaped }), scratch.dir)).toThrow(/is not inside/);
    });

    it('refuses a database behind a link that points out of it', () => {
        const link = path.join(scratch.dir, 'link');
        // A junction needs no elevated rights on Windows; elsewhere it is an ordinary symlink.
        symlinkSync(outside, link, 'junction');
        expect(() => assertScratch(env({ VRCX_DATABASE: path.join(link, 'VRCX.sqlite3') }), scratch.dir)).toThrow(
            /is not inside/
        );
    });

    it('refuses when VRCX_DATA_DIR is unset, and when VRCX_DATABASE is', () => {
        expect(() => assertScratch(env({ VRCX_DATA_DIR: undefined }), scratch.dir)).toThrow(/VRCX_DATA_DIR is not set/);
        expect(() => assertScratch(env({ VRCX_DATABASE: '' }), scratch.dir)).toThrow(/VRCX_DATABASE is not set/);
    });

    it('refuses the scratch directory itself as the data directory', () => {
        expect(() => assertScratch(env({ VRCX_DATA_DIR: scratch.dir }), scratch.dir)).toThrow(/is not inside/);
    });

    it("builds the child's environment without the parent's account or proxy settings, and cuts the network", () => {
        const saved = { ...process.env };
        process.env.VRCHAT_PASSWORD = 'real';
        process.env.VRCX_DATABASE = path.join(outside, 'live.sqlite3');
        process.env.https_proxy = 'http://corporate:8080';
        try {
            const child = harnessEnv(scratch);
            expect(child.VRCHAT_PASSWORD).toBeUndefined();
            expect(child.https_proxy).toBeUndefined();
            expect(child.VRCX_DATABASE).toBe(scratch.databasePath);
            expect(child.VRCX_WEB_BUNDLE_UPDATE).toBe('0');
            expect(child.NODE_USE_ENV_PROXY).toBe('1');
            expect(new URL(child.HTTPS_PROXY).hostname).toBe('127.0.0.1');
            expect(child.NO_PROXY).toBe('127.0.0.1,localhost');
        } finally {
            for (const key of Object.keys(process.env)) {
                if (!(key in saved)) {
                    delete process.env[key];
                }
            }
            Object.assign(process.env, saved);
        }
    });

    it('refuses to build an environment whose overrides leave the scratch directory', () => {
        mkdirSync(path.join(outside, 'data'));
        expect(() => harnessEnv(scratch, { VRCX_DATA_DIR: path.join(outside, 'data') })).toThrow(/is not inside/);
    });
});
