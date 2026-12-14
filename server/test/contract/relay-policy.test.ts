/**
 * Every `case` label of upstream's `handlePipeline` is on exactly one list
 * of `shared/protocol/relay-policy.ts`, and every listed type is still a
 * label. A new upstream type fails here, so whether it is relayed raw or
 * built on the server is decided at the sync, not discovered at run time.
 */
import { describe, expect, it } from 'vitest';

import { DERIVED_TYPES, RAW_TYPES } from '../../../shared/protocol/relay-policy.ts';
import { expectFound, findCaseLabels, findFunction, parseUpstream } from './scan.ts';

function pipelineLabels(): string[] {
    const fn = findFunction(parseUpstream('services/websocket.js'), 'handlePipeline');
    if (!fn) {
        throw new Error('found no handlePipeline in services/websocket.js');
    }
    return expectFound(findCaseLabels(fn), 'case labels in handlePipeline');
}

describe('relay policy contract', () => {
    const labels = pipelineLabels();
    const listed: string[] = [...RAW_TYPES, ...DERIVED_TYPES];

    it('lists every pipeline type upstream handles', () => {
        expect(labels.filter((label) => !listed.includes(label))).toEqual([]);
    });

    it('lists no type upstream no longer handles', () => {
        expect(listed.filter((type) => !labels.includes(type))).toEqual([]);
    });

    it('lists each type once', () => {
        expect(new Set(listed).size).toBe(listed.length);
    });
});
