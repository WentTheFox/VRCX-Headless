import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { serverModuleClosure } from './module-closure.ts';

describe('serverModuleClosure', () => {
    let dir: string;
    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'module-closure-'));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('follows local imports and skips packages', async () => {
        writeFileSync(path.join(dir, 'a.js'), "import './b.js';\nimport 'some-package';\n");
        writeFileSync(path.join(dir, 'b.js'), "export default import('./c');\n");
        writeFileSync(path.join(dir, 'c.js'), 'export {};\n');
        const closure = await serverModuleClosure([path.join(dir, 'a.js')]);
        expect(closure.map((file) => path.basename(file))).toEqual(['a.js', 'b.js', 'c.js']);
    });

    it('throws on a local import that resolves to nothing', async () => {
        writeFileSync(path.join(dir, 'a.js'), "export const later = () => import('./missing.js');\n");
        await expect(serverModuleClosure([path.join(dir, 'a.js')])).rejects.toThrow(
            /Cannot resolve '\.\/missing\.js' imported by .*a\.js/
        );
    });
});
