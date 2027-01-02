/**
 * Holds upstream's database facade to "no method argument reaches SQL text
 * except the table prefix". Every `${…}` that can reach SQL is a literal, a
 * `dbVars.*` value, or reviewed below. After an upstream sync, a new span
 * fails here: bind it in `patches/security/parameterise-user-queries.patch`,
 * or, for a value the method escapes itself and no client can pass unchecked,
 * add a reviewed entry. An entry that no longer matches fails too.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { MIN_SPANS, type ReviewedInterpolation, scanDatabaseInterpolations } from './contract/db-interpolation-scan.ts';
import { UPSTREAM_SRC } from './contract/scan.ts';

const FACADE_DIR = path.join(UPSTREAM_SRC, 'services/database');
const FIXTURE = path.resolve(import.meta.dirname, 'fixtures/db-interpolation/uncovered.js');
const BOUND_SEARCH_FIXTURE = path.resolve(import.meta.dirname, 'fixtures/db-interpolation/bound-search.js');

/** Keyed `file:method:expression`. */
const DB_SQL_INTERPOLATIONS: Record<string, ReviewedInterpolation> = {
    'activityV2.js:getCurrentUserLocationAfterV2:operator': { class: 'constant' },
    'activityV2.js:getActivitySyncStateV2:syncStateTable()': { class: 'constant' },
    'activityV2.js:upsertActivitySyncStateV2:syncStateTable()': { class: 'constant' },
    'activityV2.js:getActivitySessionsV2:sessionsTable()': { class: 'constant' },
    'activityV2.js:replaceActivitySessionsV2:sessionsTable()': { class: 'constant' },
    'activityV2.js:appendActivitySessionsV2:sessionsTable()': { class: 'constant' },
    'activityV2.js:getActivityBucketCacheV2:bucketCacheTable()': { class: 'constant' },
    'activityV2.js:upsertActivityBucketCacheV2:bucketCacheTable()': { class: 'constant' },
    'activityV2.js:insertSessions:chunkStart + index': { class: 'parameter-name' },
    'activityV2.js:insertSessions:suffix': { class: 'parameter-name' },
    'activityV2.js:insertSessions:sessionsTable()': { class: 'constant' },
    "activityV2.js:insertSessions:values.join(', ')": { class: 'parameter-name' },
    'feed.js:buildUserIdQuery:prefix': { class: 'parameter-name' },
    'feed.js:buildUserIdQuery:i': { class: 'parameter-name' },
    "feed.js:buildUserIdQuery:toPlaceholders(vipList, 'vip').join(', ')": { class: 'parameter-name' },
    "feed.js:buildUserIdQuery:toPlaceholders(excludeList, 'exclude').join(', ')": { class: 'parameter-name' },
    'feed.js:getLatestOnlineOfflineForUsers:i': { class: 'parameter-name' },
    "feed.js:getLatestOnlineOfflineForUsers:placeholders.join(', ')": { class: 'parameter-name' },
    'feed.js:getLatestLocationForUsers:i': { class: 'parameter-name' },
    'feed.js:getLatestLocationForUsers:inList': { class: 'parameter-name' },
    'feed.js:searchFeedDatabase:dateQuery': { class: 'constant' },
    'feed.js:searchFeedDatabase:userQuery': { class: 'parameter-name' },
    'feed.js:searchFeedDatabase:avatarQuery': { class: 'constant' },
    'feed.js:searchFeedDatabase:query': { class: 'constant' },
    'feed.js:searchFeedDatabase:baseColumns': { class: 'constant' },
    "feed.js:searchFeedDatabase:selects.join(' UNION ALL ')": { class: 'parameter-name' },
    'feed.js:lookupFeedDatabase:userQuery': { class: 'parameter-name' },
    'feed.js:lookupFeedDatabase:query': { class: 'constant' },
    'feed.js:lookupFeedDatabase:baseColumns': { class: 'constant' },
    "feed.js:lookupFeedDatabase:selects.join(' UNION ALL ')": { class: 'parameter-name' },
    'feed.js:getFeedByInstanceId:userQuery': { class: 'parameter-name' },
    'feed.js:getFeedByInstanceId:query': { class: 'constant' },
    'feed.js:getFeedByInstanceId:baseColumns': { class: 'constant' },
    "feed.js:getFeedByInstanceId:selects.join(' UNION ALL ')": { class: 'parameter-name' },
    'friendLogCurrent.js:setFriendLogCurrentArray:i': { class: 'parameter-name' },
    "friendLogCurrent.js:setFriendLogCurrentArray:sqlValues.join(', ')": { class: 'parameter-name' },
    "friendLogHistory.js:addFriendLogHistoryArray:line[item].replace(/'/g, \"''\")": {
        class: 'escaped',
        note: "each row's string fields; a non-string becomes NULL (friendLogHistory.js:64)"
    },
    'friendLogHistory.js:addFriendLogHistoryArray:sqlValues': {
        class: 'escaped',
        note: "each row's string fields; a non-string becomes NULL (friendLogHistory.js:64)"
    },
    "friendLogHistory.js:getFriendLogHistoryForUserId:t.replace(/'/g, \"''\")": {
        class: 'escaped',
        note: 'types; a non-string entry throws on .replace (friendLogHistory.js:90)'
    },
    "friendLogHistory.js:getFriendLogHistoryForUserId:escapedTypes.join(', ')": {
        class: 'escaped',
        note: 'types; a non-string entry throws on .replace (friendLogHistory.js:90)'
    },
    'friendLogHistory.js:getFriendLogHistoryForUserId:typeFilter': {
        class: 'escaped',
        note: 'types; a non-string entry throws on .replace (friendLogHistory.js:90)'
    },
    'gameLog.js:getGamelogDatabase:dateOffset': { class: 'constant' },
    'gameLog.js:getAllUserStats:i': { class: 'parameter-name' },
    'gameLog.js:getAllUserStats:userIdsString': { class: 'parameter-name' },
    'gameLog.js:getAllUserStats:displayNamesString': { class: 'parameter-name' },
    "gameLog.js:getAllUserStats:whereClauses.join('\\n                OR ')": { class: 'parameter-name' },
    'gameLog.js:getGameLogByLocation:i': { class: 'parameter-name' },
    "gameLog.js:getGameLogByLocation:vipPlaceholders.join(', ')": { class: 'parameter-name' },
    'gameLog.js:getGameLogByLocation:vipQuery': { class: 'parameter-name' },
    'gameLog.js:getGameLogByLocation:query': { class: 'constant' },
    'gameLog.js:getGameLogByLocation:checkString': { class: 'constant' },
    'gameLog.js:getGameLogByLocation:checkImage': { class: 'constant' },
    'gameLog.js:getGameLogByLocation:baseColumns': { class: 'constant' },
    "gameLog.js:getGameLogByLocation:selects.join(' UNION ALL ')": { class: 'parameter-name' },
    'gameLog.js:lookupGameLogDatabase:vipList[i].replaceAll("\'", "\'\'")': {
        class: 'escaped',
        note: 'vipList; a non-string entry throws on .replaceAll (gameLog.js:740)'
    },
    'gameLog.js:lookupGameLogDatabase:vipQuery': {
        class: 'escaped',
        note: 'vipList; a non-string entry throws on .replaceAll (gameLog.js:740)'
    },
    'gameLog.js:lookupGameLogDatabase:query': { class: 'constant' },
    'gameLog.js:lookupGameLogDatabase:checkString': { class: 'constant' },
    'gameLog.js:lookupGameLogDatabase:checkImage': { class: 'constant' },
    'gameLog.js:lookupGameLogDatabase:baseColumns': { class: 'constant' },
    "gameLog.js:lookupGameLogDatabase:selects.join(' UNION ALL ')": {
        class: 'escaped',
        note: 'vipList; a non-string entry throws on .replaceAll (gameLog.js:740)'
    },
    'gameLog.js:searchGameLogDatabase:i': { class: 'parameter-name' },
    "gameLog.js:searchGameLogDatabase:vipPlaceholders.join(', ')": { class: 'parameter-name' },
    'gameLog.js:searchGameLogDatabase:vipQuery': { class: 'parameter-name' },
    'gameLog.js:searchGameLogDatabase:query': { class: 'constant' },
    'gameLog.js:searchGameLogDatabase:checkString': { class: 'constant' },
    'gameLog.js:searchGameLogDatabase:checkImage': { class: 'constant' },
    'gameLog.js:searchGameLogDatabase:baseColumns': { class: 'constant' },
    "gameLog.js:searchGameLogDatabase:selects.join(' UNION ALL ')": { class: 'parameter-name' },
    "gameLog.js:getCurrentUserOnlineSessions:where.join(' AND ')": { class: 'constant' },
    'gameLog.js:getCurrentUserOnlineSessions:dateClause': { class: 'constant' },
    'gameLog.js:getCurrentUserOnlineSessionsAfter:op': { class: 'constant' },
    'gameLog.js:getMyTopWorlds:whereClause': { class: 'constant' },
    'gameLog.js:getMyTopWorlds:excludeClause': { class: 'constant' },
    'gameLog.js:getMyTopWorlds:orderBy': { class: 'constant' },
    'gameLog.js:deleteGameLogInstance:i': { class: 'parameter-name' },
    "gameLog.js:deleteGameLogInstance:eventPlaceholders.join(', ')": { class: 'parameter-name' },
    'gameLog.js:getSessionsLocationSegments:cursorClause': { class: 'constant' },
    'gameLog.js:getSessionsEventsForSegments:i': { class: 'parameter-name' },
    'gameLog.js:getSessionsEventsForSegments:locIn': { class: 'parameter-name' },
    'mutualGraph.js:getMutualGraphSnapshot:friendTable': { class: 'constant' },
    'mutualGraph.js:getMutualGraphSnapshot:linkTable': { class: 'constant' },
    'mutualGraph.js:saveMutualGraphSnapshot:linkTable': { class: 'constant' },
    "mutualGraph.js:saveMutualGraphSnapshot:friendId.replace(/'/g, \"''\")": {
        class: 'escaped',
        note: 'a current friend id, which throws on .replace when not a string (mutualGraph.js:51)'
    },
    'mutualGraph.js:saveMutualGraphSnapshot:currentFriends': {
        class: 'escaped',
        note: 'the quoted, escaped current friend ids built above it (mutualGraph.js:51)'
    },
    'mutualGraph.js:saveMutualGraphSnapshot:friendTable': { class: 'constant' },
    'mutualGraph.js:saveMutualGraphSnapshot:safe': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:saveMutualGraphSnapshot:idsToClean': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:saveMutualGraphSnapshot:safeFriendId': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:saveMutualGraphSnapshot:safeMutualId': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:saveMutualGraphSnapshot:friendValues': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:saveMutualGraphSnapshot:edgeValues': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings, and mutual ids, made strings by String() before escaping (mutualGraph.js:61, :75, :86)"
    },
    'mutualGraph.js:updateMutualsForFriend:friendTable': { class: 'constant' },
    'mutualGraph.js:updateMutualsForFriend:safeFriendId': {
        class: 'escaped',
        note: 'friendId, which throws on .replace when not a string, and mutualIds, made strings by String() (mutualGraph.js:116, :125)'
    },
    'mutualGraph.js:updateMutualsForFriend:linkTable': { class: 'constant' },
    'mutualGraph.js:updateMutualsForFriend:safeMutualId': {
        class: 'escaped',
        note: 'friendId, which throws on .replace when not a string, and mutualIds, made strings by String() (mutualGraph.js:116, :125)'
    },
    'mutualGraph.js:updateMutualsForFriend:edgeValues': {
        class: 'escaped',
        note: 'friendId, which throws on .replace when not a string, and mutualIds, made strings by String() (mutualGraph.js:116, :125)'
    },
    'mutualGraph.js:getMutualCountForAllUsers:linkTable': { class: 'constant' },
    'mutualGraph.js:upsertMutualGraphMeta:metaTable': { class: 'constant' },
    'mutualGraph.js:upsertMutualGraphMeta:escapedId': {
        class: 'escaped',
        note: 'friendId and lastFetchedAt, which throw on .replace when not strings (mutualGraph.js:162-163)'
    },
    'mutualGraph.js:upsertMutualGraphMeta:time': {
        class: 'escaped',
        note: 'friendId and lastFetchedAt, which throw on .replace when not strings (mutualGraph.js:162-163)'
    },
    'mutualGraph.js:upsertMutualGraphMeta:optedOutInt': { class: 'constant' },
    'mutualGraph.js:bulkUpsertMutualGraphMeta:escapedId': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings (mutualGraph.js:178)"
    },
    'mutualGraph.js:bulkUpsertMutualGraphMeta:now': { class: 'constant' },
    'mutualGraph.js:bulkUpsertMutualGraphMeta:optedOutInt': { class: 'constant' },
    'mutualGraph.js:bulkUpsertMutualGraphMeta:metaTable': { class: 'constant' },
    'mutualGraph.js:bulkUpsertMutualGraphMeta:values': {
        class: 'escaped',
        note: "the Map's friend ids, which throw on .replace when not strings (mutualGraph.js:178)"
    },
    'mutualGraph.js:getMutualGraphMeta:metaTable': { class: 'constant' },
    'notifications.js:lookupNotificationDatabase:userId.replaceAll("\'", "\'\'")': {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    "notifications.js:lookupNotificationDatabase:vipIds.join(',')": {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    'notifications.js:lookupNotificationDatabase:type.replaceAll("\'", "\'\'")': {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    "notifications.js:lookupNotificationDatabase:filterTypes.join(',')": {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    'notifications.js:lookupNotificationDatabase:search': {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    'notifications.js:lookupNotificationDatabase:vipQuery': {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    'notifications.js:lookupNotificationDatabase:filterQuery': {
        class: 'escaped',
        note: 'search, filters and vipList; a non-string throws on .replaceAll (notifications.js:33, :38, :44)'
    },
    'tableAlter.js:updateTableForGroupNames:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableAlter.js:addFriendLogFriendNumber:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableAlter.js:updateTableForAvatarHistory:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableAlter.js:addPerformanceIndexes:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableAlter.js:addFeedBioLinks:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableAlter.js:addFeedBioLinks:column': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:cleanLegendFromFriendLog:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixNegativeGPS:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixBrokenLeaveEntries:entry': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixBrokenLeaveEntries:badEntriesList': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixBrokenGroupInvites:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixBrokenNotifications:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixBrokenGroupChange:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    },
    'tableFixes.js:fixCancelFriendRequestTypo:tableName': {
        class: 'constant',
        note: 'table names and row ids the method reads from the database itself; the RPC target refuses it'
    }
};

function facadeFiles(): string[] {
    return readdirSync(FACADE_DIR)
        .filter((name) => name.endsWith('.js'))
        .map((name) => path.join(FACADE_DIR, name));
}

describe('database SQL interpolation contract', () => {
    it('finds no argument in SQL text outside the reviewed entries', () => {
        const result = scanDatabaseInterpolations(facadeFiles(), DB_SQL_INTERPOLATIONS);
        expect(result.failures).toEqual([]);
        expect(result.spans.length).toBeGreaterThanOrEqual(MIN_SPANS);
        for (const [file, count] of Object.entries(result.methodsPerFile)) {
            expect(count, file).toBeGreaterThanOrEqual(1);
        }
    });

    it('gives every escaped entry the argument and where a non-string stops', () => {
        const escaped = Object.entries(DB_SQL_INTERPOLATIONS).filter(([, entry]) => entry.class === 'escaped');
        expect(escaped.length).toBeGreaterThan(0);
        for (const [key, entry] of escaped) {
            expect(entry.note, key).toMatch(/\.js:\d+/);
        }
    });

    it('fails on a method that interpolates its argument', () => {
        const result = scanDatabaseInterpolations([FIXTURE], {});
        expect(result.failures).toEqual([expect.stringMatching(/^uncovered\.js:\d+ getById: \$\{id\} /)]);
    });

    it('passes a bound const but still fails the same argument put into SQL text', () => {
        const result = scanDatabaseInterpolations([BOUND_SEARCH_FIXTURE], {});
        expect(result.failures).toEqual([
            expect.stringMatching(/^bound-search\.js:\d+ searchAlsoUnbound: \$\{search\} /),
            expect.stringMatching(/^bound-search\.js:\d+ searchConstInSql: \$\{search\} /),
            expect.stringMatching(/^bound-search\.js:\d+ searchConstInSql: \$\{searchLike\} /)
        ]);
    });

    it('fails on a reviewed entry that matches nothing', () => {
        const result = scanDatabaseInterpolations([FIXTURE], {
            'uncovered.js:getById:id': { class: 'constant' },
            'uncovered.js:gone:value': { class: 'constant' }
        });
        expect(result.failures).toEqual([expect.stringMatching(/^reviewed entry uncovered\.js:gone:value /)]);
    });
});
