/**
 * Inside an observed notification's apply, both database shims answer the
 * two writes the server has already made with nothing, and send them as
 * usual outside it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpcCall = vi.hoisted(() => vi.fn(async (_target: string, _method: string, _args?: unknown[]) => 'sent'));
vi.mock('../../../client-web/shims/rpc-client.ts', () => ({ rpcCall }));
vi.mock('../../../client-desktop/shims/agent-rpc.ts', () => ({ rpcCall }));

const { database: webDatabase } = await import('../../../client-web/shims/database.ts');
const { database: desktopDatabase } = await import('../../../client-desktop/shims/database.ts');
const { withServerWrittenNotifications } = await import('../../../client-web/shims/notification-write-scope.ts');

beforeEach(() => rpcCall.mockClear());

describe.each([
    ['web', webDatabase],
    ['desktop', desktopDatabase]
])('the %s database shim', (_name, database: any) => {
    it('answers the server-written notification writes empty inside the scope', async () => {
        const results = withServerWrittenNotifications(() => [
            database.addNotificationToDatabase({ id: 'not_1' }),
            database.addNotificationV2ToDatabase({ id: 'not_2' }),
            database.recordNotificationDelivery('not_1')
        ]);
        expect(await Promise.all(results)).toEqual([undefined, undefined, undefined]);
        expect(rpcCall).not.toHaveBeenCalled();
    });

    it('answers them empty outside it too, since the server writes every notification row, and sends other writes', async () => {
        expect(await database.addNotificationToDatabase({ id: 'not_1' })).toBeUndefined();
        await withServerWrittenNotifications(() => database.setUserMemo('usr_1', 'x'));
        expect(rpcCall.mock.calls.map(([, method]) => method)).toEqual(['setUserMemo']);
    });
});
