/**
 * Every game-log line type upstream's `addGameLogEntry` handles is classed
 * for device ingest (`shared/protocol/game-log-types.ts`): processed by the
 * server, or read on the device only. A new type upstream fails here until
 * someone decides which it is.
 */
import { describe, expect, it } from 'vitest';

import { DEVICE_ONLY_TYPES, PROCESSED_TYPES } from '../../../shared/protocol/game-log-types.ts';
import { expectFound, findCaseLabels, findFunction, parseUpstream } from './scan.ts';

describe('game-log line types', () => {
    const source = parseUpstream('coordinators/gameLogCoordinator.js');
    const addGameLogEntry = findFunction(source, 'addGameLogEntry');

    it('classes every case label of addGameLogEntry', () => {
        expect(addGameLogEntry).toBeDefined();
        const labels = expectFound(findCaseLabels(addGameLogEntry), 'case labels in addGameLogEntry');
        const unclassed = labels.filter((label) => !PROCESSED_TYPES.has(label) && !DEVICE_ONLY_TYPES.has(label));
        expect(unclassed).toEqual([]);
    });

    it('puts no type in both classes', () => {
        expect([...PROCESSED_TYPES].filter((type) => DEVICE_ONLY_TYPES.has(type))).toEqual([]);
    });
});
