/**
 * `client-web/shims/table-reload.ts`: the Feed and Game Log reloads query the
 * database as the upstream loaders do, fill the tables, and write no setting.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
    const calls: { method: string; args: unknown[] }[] = [];
    const rowsFor: Record<string, unknown[] | Error> = {};
    const database = new Proxy(
        {},
        {
            get:
                (_target, method: string) =>
                async (...args: unknown[]) => {
                    calls.push({ method, args });
                    const rows = rowsFor[method] ?? [];
                    if (rows instanceof Error) {
                        throw rows;
                    }
                    return rows;
                }
        }
    );
    const configWrites: string[] = [];
    const configRepository = new Proxy(
        {},
        {
            get:
                (_target, method: string) =>
                async (...args: unknown[]) => {
                    configWrites.push(`${method}(${JSON.stringify(args[0])})`);
                }
        }
    );
    const feedStore = { feedTable: {} as Record<string, any>, feedTableData: [] as unknown[] };
    const gameLogStore = {
        gameLogTable: {} as Record<string, any>,
        gameLogTableData: [] as unknown[],
        gameLogIsFriend: (row: { userId?: string }) => row.userId === 'usr_friend',
        gameLogIsFavorite: (row: { userId?: string }) => row.userId === 'usr_fav'
    };
    const friendStore = { localFavoriteFriends: new Set(['usr_fav']) };
    const vrcxStore = { searchLimit: 5000 };
    return {
        calls,
        rowsFor,
        database,
        configWrites,
        configRepository,
        feedStore,
        gameLogStore,
        friendStore,
        vrcxStore
    };
});

vi.mock('../../../vrcx/src/services/database/index.js', () => ({ database: mocks.database }));
vi.mock('../../../vrcx/src/services/config.js', () => ({ default: mocks.configRepository }));
vi.mock('../../../vrcx/src/stores/feed.js', () => ({ useFeedStore: () => mocks.feedStore }));
vi.mock('../../../vrcx/src/stores/gameLog/index.js', () => ({ useGameLogStore: () => mocks.gameLogStore }));
vi.mock('../../../vrcx/src/stores/friend.js', () => ({ useFriendStore: () => mocks.friendStore }));
vi.mock('../../../vrcx/src/stores/vrcx.js', () => ({ useVrcxStore: () => mocks.vrcxStore }));

const { reloadFeedTable, reloadGameLogTable } = await import('../../../client-web/shims/table-reload.ts');

describe('table reload', () => {
    beforeEach(() => {
        mocks.calls.length = 0;
        mocks.configWrites.length = 0;
        for (const key of Object.keys(mocks.rowsFor)) {
            delete mocks.rowsFor[key];
        }
        mocks.feedStore.feedTable = {
            search: '',
            dateFrom: '',
            dateTo: '',
            vip: false,
            loading: false,
            filter: ['GPS'],
            excludedUserIds: ['usr_x']
        };
        mocks.feedStore.feedTableData = [{ stale: true }];
        mocks.gameLogStore.gameLogTable = { search: '', vip: false, loading: false, filter: ['Location'] };
        mocks.gameLogStore.gameLogTableData = [{ stale: true }];
    });

    it('looks the feed up with the table filter and excluded users', async () => {
        mocks.rowsFor.lookupFeedDatabase = [{ id: 1 }];
        await reloadFeedTable();
        expect(mocks.calls).toEqual([{ method: 'lookupFeedDatabase', args: [['GPS'], [], undefined, ['usr_x']] }]);
        expect(mocks.feedStore.feedTableData).toEqual([{ id: 1 }]);
        expect(mocks.feedStore.feedTable.loading).toBe(false);
        expect(mocks.configWrites).toEqual([]);
    });

    it('searches the feed when a search or date range is set, passing the VIP list', async () => {
        Object.assign(mocks.feedStore.feedTable, { search: ' bob ', dateFrom: '2026-01-01', vip: true });
        await reloadFeedTable();
        expect(mocks.calls).toEqual([
            {
                method: 'searchFeedDatabase',
                args: ['bob', ['GPS'], ['usr_fav'], 5000, '2026-01-01', '', ['usr_x']]
            }
        ]);
        expect(mocks.configWrites).toEqual([]);
    });

    it('looks the game log up and marks friends and favourites', async () => {
        mocks.rowsFor.lookupGameLogDatabase = [{ userId: 'usr_friend' }, { userId: 'usr_fav' }];
        await reloadGameLogTable();
        expect(mocks.calls).toEqual([{ method: 'lookupGameLogDatabase', args: [['Location'], []] }]);
        expect(mocks.gameLogStore.gameLogTableData).toEqual([
            { userId: 'usr_friend', isFriend: true, isFavorite: false },
            { userId: 'usr_fav', isFriend: false, isFavorite: true }
        ]);
        expect(mocks.gameLogStore.gameLogTable.loading).toBe(false);
        expect(mocks.configWrites).toEqual([]);
    });

    it('searches the game log when a search is set', async () => {
        Object.assign(mocks.gameLogStore.gameLogTable, { search: 'world', vip: true });
        await reloadGameLogTable();
        expect(mocks.calls).toEqual([
            { method: 'searchGameLogDatabase', args: ['world', ['Location'], ['usr_fav'], 5000] }
        ]);
        expect(mocks.configWrites).toEqual([]);
    });

    it('clears the loading flag when the query fails', async () => {
        mocks.rowsFor.lookupFeedDatabase = new Error('boom');
        await expect(reloadFeedTable()).rejects.toThrow('boom');
        expect(mocks.feedStore.feedTable.loading).toBe(false);
    });
});
