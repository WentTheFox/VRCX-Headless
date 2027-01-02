import { describe, expect, test } from 'vitest';

import { parseLocation } from '../../../../shared/utils/locationParser';
import { isSelectedRoom } from '../selectedRoom';

const tag = 'wrld_1:12345~region(eu)';

describe('isSelectedRoom', () => {
    const worldDialog = { $location: parseLocation(tag) };

    test('the instance the dialog was opened from', () => {
        expect(isSelectedRoom({ location: tag }, worldDialog)).toBe(true);
    });

    test('another instance of the same world', () => {
        expect(isSelectedRoom({ location: 'wrld_1:999~region(eu)' }, worldDialog)).toBe(false);
    });

    test('a dialog opened for a world alone', () => {
        expect(isSelectedRoom({ location: 'wrld_1' }, { $location: parseLocation('wrld_1') })).toBe(false);
        expect(isSelectedRoom({ location: tag }, {})).toBe(false);
    });
});
