/**
 * `server/vite-alias-plugin.ts`: aliases are keyed by resolved path, and a
 * replacement module may import the module it replaces (the desktop client's
 * run-time dispatchers pick between the two).
 */
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { headlessAliasPlugin } from '../vite-alias-plugin.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const real = path.join(repoRoot, 'vrcx-patched', 'src', 'services', 'config.js');
const replacement = path.join(repoRoot, 'client-desktop', 'shims', 'config.ts');

const plugin = headlessAliasPlugin({ 'vrcx-patched/src/services/config.js': 'client-desktop/shims/config.ts' }, {});
const resolveId: (source: string, importer?: string) => unknown = (source, importer) =>
    (plugin as any).resolveId(source, importer);

describe('headlessAliasPlugin', () => {
    it('replaces the module for any importer, however the import is spelled', () => {
        const importer = path.join(repoRoot, 'vrcx-patched', 'src', 'stores', 'settings', 'general.js');
        expect(resolveId('../../services/config', importer)).toBe(replacement);
        expect(resolveId(real, importer)).toBe(replacement);
    });

    it('lets the replacement import the module it replaces', () => {
        expect(resolveId(real, replacement)).toBeNull();
        expect(resolveId(real, `${replacement}?used`)).toBeNull();
    });

    it('still replaces it for a different replacement file', () => {
        const other = path.join(repoRoot, 'client-desktop', 'shims', 'database.ts');
        expect(resolveId(real, other)).toBe(replacement);
    });
});
