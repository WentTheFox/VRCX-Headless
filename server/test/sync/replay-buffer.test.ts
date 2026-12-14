import { describe, expect, it } from 'vitest';

import { ReplayBuffer } from '../../src/sync/replay-buffer.ts';

const entry = (seq: number, at = 0, bytes = 10) => ({ seq, text: `m${seq}`, bytes, at });

describe('ReplayBuffer', () => {
    it('slices the entries after a seq, and nothing when the client is up to date', () => {
        const buffer = new ReplayBuffer({ now: () => 0 });
        for (let seq = 1; seq <= 5; seq++) buffer.append(entry(seq));
        expect(buffer.slice(2).map((e) => e.seq)).toEqual([3, 4, 5]);
        expect(buffer.slice(0).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
        expect(buffer.slice(5)).toEqual([]);
    });

    it('answers null for a seq ahead of the last one published', () => {
        const buffer = new ReplayBuffer({ now: () => 0 });
        buffer.append(entry(1));
        expect(buffer.slice(7)).toBeNull();
    });

    it('trims by count', () => {
        const buffer = new ReplayBuffer({ now: () => 0, limits: { maxCount: 3 } });
        for (let seq = 1; seq <= 5; seq++) buffer.append(entry(seq));
        expect(buffer.size).toBe(3);
        expect(buffer.slice(1)).toBeNull();
        expect(buffer.slice(2).map((e) => e.seq)).toEqual([3, 4, 5]);
    });

    it('trims by bytes', () => {
        const buffer = new ReplayBuffer({ now: () => 0, limits: { maxBytes: 25 } });
        for (let seq = 1; seq <= 4; seq++) buffer.append(entry(seq));
        expect(buffer.bytes).toBe(20);
        expect(buffer.slice(1)).toBeNull();
        expect(buffer.slice(2).map((e) => e.seq)).toEqual([3, 4]);
    });

    it('trims by age, also when only read', () => {
        let now = 0;
        const buffer = new ReplayBuffer({ now: () => now, limits: { maxAgeMs: 1000 } });
        buffer.append(entry(1, 0));
        buffer.append(entry(2, 500));
        now = 1200;
        expect(buffer.slice(0)).toBeNull();
        expect(buffer.slice(1).map((e) => e.seq)).toEqual([2]);
        now = 2000;
        expect(buffer.slice(1)).toBeNull();
        expect(buffer.slice(2)).toEqual([]);
    });

    it('clears entries, bytes and the last seq when a new epoch starts', () => {
        const buffer = new ReplayBuffer({ now: () => 0 });
        for (let seq = 1; seq <= 5; seq++) buffer.append(entry(seq));
        buffer.clear();
        expect(buffer.size).toBe(0);
        expect(buffer.bytes).toBe(0);
        expect(buffer.lastSeq).toBe(0);
        expect(buffer.firstSeq).toBeNull();
        expect(buffer.slice(0)).toEqual([]);
        buffer.append(entry(1));
        expect(buffer.slice(0).map((e) => e.seq)).toEqual([1]);
    });

    it('keeps working past its compaction point', () => {
        const buffer = new ReplayBuffer({ now: () => 0, limits: { maxCount: 10 } });
        for (let seq = 1; seq <= 5000; seq++) buffer.append(entry(seq));
        expect(buffer.size).toBe(10);
        expect(buffer.slice(4995).map((e) => e.seq)).toEqual([4996, 4997, 4998, 4999, 5000]);
    });
});
