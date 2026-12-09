import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import forkEn from '../en.json';
import upstreamEn from '../../en.json';
import { withForkStrings } from '../index.js';
import { mergeMessages } from '../merge.js';

describe('mergeMessages', () => {
    it('adds and replaces nested strings without changing its arguments', () => {
        const base = { a: { b: 'upstream', c: 'kept' }, d: 'kept' };
        const overlay = { a: { b: 'fork', e: 'added' }, f: { g: 'new branch' } };
        expect(mergeMessages(base, overlay)).toEqual({
            a: { b: 'fork', c: 'kept', e: 'added' },
            d: 'kept',
            f: { g: 'new branch' }
        });
        expect(base).toEqual({ a: { b: 'upstream', c: 'kept' }, d: 'kept' });
    });
});

describe('withForkStrings', () => {
    it("lays the fork's strings over upstream's English ones", () => {
        const messages = withForkStrings('en', upstreamEn);
        expect(messages.nav_menu.github).toBe(forkEn.nav_menu.github);
        expect(messages.nav_menu.github).not.toBe(upstreamEn.nav_menu.github);
        // An upstream key the fork does not touch is still there.
        expect(messages.language).toBe(upstreamEn.language);
    });

    it('leaves other locales alone; they fall back to English for fork keys', () => {
        const messages = { nav_menu: { github: 'translated' } };
        expect(withForkStrings('hu', messages)).toBe(messages);
    });
});

describe('fork/en.json', () => {
    // After an upstream sync, an overlaid key whose shape changed upstream
    // (a string that became a group of keys, or the reverse) would silently
    // replace upstream's strings. This fails instead, naming the key.
    it('matches the shape of every upstream key it overrides', () => {
        const mismatches = [];
        const walk = (fork, upstream, path) => {
            for (const [key, value] of Object.entries(fork)) {
                if (!(key in upstream)) {
                    continue;
                }
                const forkIsGroup = typeof value === 'object';
                const upstreamIsGroup = typeof upstream[key] === 'object';
                if (forkIsGroup !== upstreamIsGroup) {
                    mismatches.push(`${path}${key}`);
                } else if (forkIsGroup) {
                    walk(value, upstream[key], `${path}${key}.`);
                }
            }
        };
        walk(forkEn, upstreamEn, '');
        expect(mismatches).toEqual([]);
    });

    it('is not picked up as a language by upstream', () => {
        const index = readFileSync('src/localization/index.js', 'utf8');
        // Upstream globs only its own folder; a recursive glob would load
        // fork/en.json as a language called fork/en.
        expect(index).toMatch(/import\.meta\.glob\(\s*'\.\/\*\.json'/);
        expect(index).not.toMatch(/glob\(\s*'[^']*\*\*/);
    });
});
