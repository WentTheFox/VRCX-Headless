import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    assertNoSplitCopies,
    assertOneCopy,
    directPackages,
    isBareSpecifier,
    main,
    packageOf,
    type ModuleRecord
} from './one-copy.ts';

let root: string;

beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'vrcx-one-copy-'));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

/** A package directory with an `index.js` and a `package.json` at `version`. */
function makePackage(dir: string, version = '1.0.0'): string {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version }));
    writeFileSync(path.join(dir, 'index.js'), '');
    return dir;
}

function loaded(file: string, specifier = 'pkg', parent = path.join(root, 'app', 'main.js')): ModuleRecord {
    return { specifier, parentURL: pathToFileURL(parent).href, url: pathToFileURL(file).href };
}

describe('packageOf', () => {
    it('takes the last node_modules entry, scoped names included', () => {
        const file = path.join(root, 'node_modules', 'a', 'node_modules', '@vue', 'runtime-core', 'dist', 'x.js');
        expect(packageOf(file)).toEqual({
            name: '@vue/runtime-core',
            dir: path.join(root, 'node_modules', 'a', 'node_modules', '@vue', 'runtime-core')
        });
    });

    it('returns null outside node_modules', () => {
        expect(packageOf(path.join(root, 'server', 'src', 'cli.ts'))).toBeNull();
    });
});

describe('assertOneCopy', () => {
    it('counts two paths to one package through a link once', () => {
        const store = makePackage(path.join(root, 'node_modules', '.pnpm', 'vue@3', 'node_modules', 'vue'));
        const link = path.join(root, 'node_modules', 'vue');
        // A junction needs no privilege on Windows; elsewhere it is an ordinary symlink.
        symlinkSync(store, link, 'junction');
        const records = [loaded(path.join(store, 'index.js')), loaded(path.join(link, 'index.js'))];
        expect(assertOneCopy(records, ['vue'])).toEqual(new Map([['vue', store]]));
    });

    it('counts two real directories as two copies', () => {
        const first = makePackage(path.join(root, 'node_modules', 'vue'));
        const second = makePackage(path.join(root, 'server', 'node_modules', 'vue'));
        const records = [loaded(path.join(first, 'index.js')), loaded(path.join(second, 'index.js'))];
        expect(() => assertOneCopy(records, ['vue'])).toThrow(/vue: 2 copies/);
    });

    it('fails for a package that was never loaded', () => {
        const vue = makePackage(path.join(root, 'node_modules', 'vue'));
        expect(() => assertOneCopy([loaded(path.join(vue, 'index.js'))], ['pinia'])).toThrow(/pinia: never loaded/);
    });

    it('fails on an empty record', () => {
        expect(() => assertOneCopy([], ['vue'])).toThrow(/empty/);
    });
});

describe('assertNoSplitCopies', () => {
    it('allows a dependency of a dependency at two versions', () => {
        const six = makePackage(path.join(root, 'node_modules', 'vue-i18n', 'node_modules', 'devtools'), '6.6.4');
        const eight = makePackage(path.join(root, 'node_modules', 'devtools'), '8.2.1');
        const records = [loaded(path.join(six, 'index.js')), loaded(path.join(eight, 'index.js'))];
        expect(assertNoSplitCopies(records)).toBe(1);
    });

    it('fails on one version loaded from two directories', () => {
        const first = makePackage(path.join(root, 'node_modules', '.pnpm', 'q_vue@a', 'node_modules', 'q'), '5.0.0');
        const second = makePackage(path.join(root, 'node_modules', '.pnpm', 'q_vue@b', 'node_modules', 'q'), '5.0.0');
        const records = [loaded(path.join(first, 'index.js')), loaded(path.join(second, 'index.js'))];
        expect(() => assertNoSplitCopies(records)).toThrow(/q@5\.0\.0: 2 copies/);
    });

    it('fails on an empty record, and on one with no package in it', () => {
        expect(() => assertNoSplitCopies([])).toThrow(/empty/);
        expect(() => assertNoSplitCopies([loaded(path.join(root, 'app', 'a.js'))])).toThrow(/no package/);
    });
});

describe('directPackages', () => {
    it('lists bare imports from code outside node_modules that resolved into it', () => {
        const vue = makePackage(path.join(root, 'node_modules', 'vue'));
        const shared = makePackage(path.join(root, 'node_modules', '@vue', 'shared'));
        const records = [
            loaded(path.join(vue, 'index.js'), 'vue'),
            // Imported by vue itself, not by the app.
            loaded(path.join(shared, 'index.js'), '@vue/shared', path.join(vue, 'index.js')),
            // An alias to a shim.
            loaded(path.join(root, 'server', 'shims', 'toast.ts'), 'vue-sonner'),
            loaded(path.join(root, 'app', 'b.js'), './b.js')
        ];
        expect(directPackages(records)).toEqual(['vue']);
    });

    it('tells bare specifiers from paths, URLs and built-ins', () => {
        expect(isBareSpecifier('@vue/runtime-core')).toBe(true);
        expect(isBareSpecifier('vue')).toBe(true);
        for (const specifier of ['./a.js', '../a', '/abs', 'file:///x.js', 'data:text/javascript,', 'node:fs', 'fs']) {
            expect(isBareSpecifier(specifier)).toBe(false);
        }
    });
});

describe('main', () => {
    it('exits 1 for a record with a second copy of a shared package, 0 for one copy', () => {
        const names = ['vue', 'pinia', '@vue/runtime-core', 'vue-router', 'vue-i18n', '@tanstack/vue-query'];
        const records = names.map((name) =>
            loaded(path.join(makePackage(path.join(root, 'node_modules', ...name.split('/'))), 'index.js'), name)
        );
        const file = path.join(root, 'modules.jsonl');
        const quiet = () => {};
        writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n'));
        expect(main([file], quiet, quiet)).toBe(0);

        const second = makePackage(path.join(root, 'other', 'node_modules', 'vue'));
        writeFileSync(
            file,
            [...records, loaded(path.join(second, 'index.js'), 'vue')].map((r) => JSON.stringify(r)).join('\n')
        );
        const errors: string[] = [];
        expect(main([file], quiet, (line) => errors.push(line))).toBe(1);
        expect(errors.join('\n')).toMatch(/vue: 2 copies/);
    });

    it('reports, without failing, a dependency of a dependency nested twice at one version', () => {
        const records = ['vue', 'pinia', '@vue/runtime-core', 'vue-router', 'vue-i18n', '@tanstack/vue-query'].map(
            (name) =>
                loaded(path.join(makePackage(path.join(root, 'node_modules', ...name.split('/'))), 'index.js'), name)
        );
        for (const parent of ['pinia', 'vue-router']) {
            const nested = makePackage(path.join(root, 'node_modules', parent, 'node_modules', 'devtools'), '8.2.1');
            records.push(
                loaded(path.join(nested, 'index.js'), 'devtools', path.join(root, 'node_modules', parent, 'index.js'))
            );
        }
        const file = path.join(root, 'modules.jsonl');
        writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n'));
        const lines: string[] = [];
        expect(
            main(
                [file],
                (line) => lines.push(line),
                () => {}
            )
        ).toBe(0);
        expect(lines.join('\n')).toMatch(/note: .*devtools@8\.2\.1: 2 copies/);
    });

    it('exits 1 for an empty record and 2 without a file', () => {
        const file = path.join(root, 'empty.jsonl');
        writeFileSync(file, '');
        const quiet = () => {};
        expect(main([file], quiet, quiet)).toBe(1);
        expect(main([], quiet, quiet)).toBe(2);
    });
});
