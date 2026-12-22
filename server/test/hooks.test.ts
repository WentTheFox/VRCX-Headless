/**
 * `server/hooks.mts` takes its alias set from its registration data: the
 * server registers `server/aliases.ts`, the headless client its own set.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { initialize, resolve } from '../hooks.mts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const fileUrl = (relative: string) => pathToFileURL(path.join(repoRoot, relative)).href;
const fixtures = 'server/test/fixtures/hooks';
const parentURL = fileUrl(`${fixtures}/parent.js`);
const next = async (specifier: string) => ({ url: `next:${specifier}` });

async function resolveFrom(specifier: string, parent: string = parentURL) {
    return (await resolve(specifier, { parentURL: parent }, next)).url;
}

// One module instance, so the order matters: the server's set first, then the fixture's.
describe('resolve hook alias sets', () => {
    it("uses the server's aliases when registered without data", async () => {
        await initialize();
        await initialize({});

        expect(await resolveFrom('../../../../vrcx-patched/src/plugins/i18n.js')).toBe(
            fileUrl('server/src/shims/i18n.ts')
        );
        expect(await resolveFrom('vue-sonner')).toBe(fileUrl('server/src/shims/toast.ts'));
        expect(await resolveFrom('./original.js')).toBe(fileUrl(`${fixtures}/original.js`));
    });

    it("replaces them with the set in the data's alias module", async () => {
        await initialize({ aliasModule: fileUrl(`${fixtures}/aliases.ts`) });

        expect(await resolveFrom('./original')).toBe(fileUrl(`${fixtures}/replacement.js`));
        expect(await resolveFrom('fixture-package')).toBe(fileUrl(`${fixtures}/replacement.js`));
        expect(await resolveFrom('vue-sonner')).toBe('next:vue-sonner');
        expect(await resolveFrom('../../../../vrcx-patched/src/plugins/i18n.js')).toBe(
            fileUrl('vrcx-patched/src/plugins/i18n.js')
        );
    });

    it('lets a replacement import the module it replaces', async () => {
        await initialize({ aliasModule: fileUrl(`${fixtures}/aliases.ts`) });

        expect(await resolveFrom('./original.js', fileUrl(`${fixtures}/replacement.js`))).toBe(
            fileUrl(`${fixtures}/original.js`)
        );
    });
});
