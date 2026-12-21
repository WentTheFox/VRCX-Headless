import { describe, expect, it } from 'vitest';

import { compareDependencies, main } from '../scripts/check-deps.ts';

describe('check-deps', () => {
    it('passes on this checkout (server/package.json matches vrcx-patched/package.json)', () => {
        const lines = [];
        expect(main({ log: (line) => lines.push(line), error: (line) => lines.push(line) })).toBe(0);
        expect(lines.at(-1)).toMatch(/all consistent with vrcx-patched\/package\.json/);
    });

    it('fails and names the drift, listing server-only dependencies', () => {
        const manifests = {
            'vrcx-patched/package.json': { devDependencies: { vue: '^3.5.0' } },
            'server/package.json': { dependencies: { vue: '^3.4.0', ws: '^8.0.0' } }
        };
        const logs = [];
        const errors = [];
        const code = main({ log: (l) => logs.push(l), error: (l) => errors.push(l), read: (p) => manifests[p] });
        expect(code).toBe(1);
        expect(logs).toEqual(['Server-only dependencies (not used by the client build): ws@^8.0.0']);
        expect(errors[0]).toContain('vue: server declares ^3.4.0, vrcx-patched/package.json declares ^3.5.0');
    });

    it('reports a range that differs from vrcx-patched/package.json', () => {
        const result = compareDependencies(
            { dependencies: { ws: '^8.0.0' }, devDependencies: { vue: '^3.5.0' } },
            { dependencies: { ws: '^8.0.0', vue: '^3.4.0', 'tough-cookie': '^6.0.0' } }
        );
        expect(result.problems).toEqual(['  vue: server declares ^3.4.0, vrcx-patched/package.json declares ^3.5.0']);
        expect(result.serverOnly).toEqual(['tough-cookie@^6.0.0']);
        expect(result.count).toBe(3);
    });
});
