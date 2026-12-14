/**
 * The read twins re-fetch a change's reply after the server no longer has
 * it, so each must only read: a twin that changed something would repeat
 * the change it stands in for.
 */
import { describe, expect, it } from 'vitest';

import { READ_TWINS, readTwinFor } from '../../../shared/link/read-twins.ts';

describe('read twins', () => {
    it('are all GETs', () => {
        expect(READ_TWINS.length).toBeGreaterThan(0);
        for (const twin of READ_TWINS) {
            expect(twin.read.method).toBe('GET');
            expect(twin.change.method).not.toBe('GET');
        }
    });

    it('re-reads a status change with GET auth/user, without its body', () => {
        const options = {
            url: 'https://api.vrchat.cloud/api/1/users/usr_00000000-0000-4000-8000-000000000001',
            method: 'PUT',
            body: '{"status":"busy"}',
            headers: { 'Content-Type': 'application/json' }
        };
        expect(readTwinFor('webapi', 'Execute', [options])).toEqual([
            {
                url: 'https://api.vrchat.cloud/api/1/auth/user',
                method: 'GET',
                headers: { 'Content-Type': 'application/json' }
            }
        ]);
    });

    it('has none for other calls', () => {
        const url = 'https://api.vrchat.cloud/api/1/users/usr_1';
        expect(readTwinFor('webapi', 'Execute', [{ url, method: 'GET' }])).toBeNull();
        expect(readTwinFor('webapi', 'Execute', [{ url: `${url}/friendRequest`, method: 'PUT' }])).toBeNull();
        expect(readTwinFor('webapi', 'Execute', [{ url: 'not a url', method: 'PUT' }])).toBeNull();
        expect(readTwinFor('webapi', 'Execute', [])).toBeNull();
        expect(readTwinFor('db', 'addFriendLogHistoryArray', [[]])).toBeNull();
    });
});
