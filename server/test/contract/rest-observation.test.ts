/**
 * Every call in upstream that applies an object is accounted for by REST
 * observation (`server/src/ingest/rest-observer.ts`): it applies a VRChat
 * answer the server observes, is exempt because what it applies is not a
 * proxied answer, or calls a function the server does not need to follow.
 *
 * An observed site records the argument its call passes as written. The
 * server reproduces what the call site does to the answer before applying
 * it (`rest-apply.ts`), so a changed argument fails here, and someone
 * checks whether the server's apply still matches.
 *
 * Sites are named by file, enclosing function and argument, not by line,
 * so an unrelated edit above one does not fail the test.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import type { ObservedKind } from '../../src/ingest/rest-apply.ts';
import { expectFound, UPSTREAM_SRC } from './scan.ts';

/** Functions whose every call site is listed as observed or exempt. */
const FOLLOWED = [
    'applyUser',
    'applyCurrentUser',
    'applyPublicProfile',
    'applyGroup',
    'handleGroupList',
    'handleGroupUserInstances',
    'handleNotification',
    'handleNotificationV2'
];

type Site = { file: string; in: string; call: string; argument: string };

/** Calls that apply an answer the server observes, by kind. */
const OBSERVED: (Site & { kind: ObservedKind })[] = [
    { kind: 'user', file: 'api/user.ts', in: 'getUser', call: 'applyUser', argument: 'json' },
    { kind: 'user', file: 'api/friend.ts', in: 'getFriends', call: 'applyUser', argument: 'user' },
    { kind: 'user', file: 'stores/search.js', in: 'moreSearchUser', call: 'applyUser', argument: 'json' },
    // The friends pages again, at sign-in.
    { kind: 'user', file: 'stores/friend.js', in: 'initFriendLog', call: 'applyUser', argument: 'friend' },
    { kind: 'currentUser', file: 'api/user.ts', in: 'addUserTags', call: 'applyCurrentUser', argument: 'json' },
    { kind: 'currentUser', file: 'api/user.ts', in: 'removeUserTags', call: 'applyCurrentUser', argument: 'json' },
    { kind: 'currentUser', file: 'api/user.ts', in: 'saveCurrentUser', call: 'applyCurrentUser', argument: 'json' },
    { kind: 'currentUser', file: 'api/avatar.ts', in: 'selectAvatar', call: 'applyCurrentUser', argument: 'json' },
    {
        kind: 'currentUser',
        file: 'api/avatar.ts',
        in: 'selectFallbackAvatar',
        call: 'applyCurrentUser',
        argument: 'json'
    },
    {
        kind: 'currentUser',
        file: 'coordinators/authCoordinator.js',
        in: 'runLoginSuccessFlow',
        call: 'applyCurrentUser',
        argument: 'json'
    },
    {
        kind: 'publicProfile',
        file: 'api/user.ts',
        in: 'getPublicProfile',
        call: 'applyPublicProfile',
        argument: 'json'
    },
    { kind: 'group', file: 'api/group.ts', in: 'getGroup', call: 'applyGroup', argument: 'json' },
    {
        kind: 'group',
        file: 'coordinators/groupCoordinator.js',
        in: 'showGroupDialog',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'group',
        file: 'coordinators/groupCoordinator.js',
        in: 'getGroupDialogGroup',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'group',
        file: 'coordinators/groupCoordinator.js',
        in: 'onGroupJoined',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'group',
        file: 'coordinators/groupCoordinator.js',
        in: 'onGroupLeft',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'group',
        file: 'coordinators/groupCoordinator.js',
        in: 'loadCurrentUserGroups',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'group',
        file: 'components/dialogs/InviteGroupDialog.vue',
        in: 'isAllowedToInviteToGroup',
        call: 'applyGroup',
        argument: 'args.json'
    },
    {
        kind: 'groupList',
        file: 'coordinators/groupCoordinator.js',
        in: 'getCurrentUserGroups',
        call: 'handleGroupList',
        argument: 'args'
    },
    // The same items again, once handleGroupList has set each one's id to its group's.
    {
        kind: 'groupList',
        file: 'coordinators/groupCoordinator.js',
        in: 'getCurrentUserGroups',
        call: 'applyGroup',
        argument: 'group'
    },
    {
        kind: 'groupList',
        file: 'coordinators/groupCoordinator.js',
        in: 'handleGroupList',
        call: 'applyGroup',
        argument: 'json'
    },
    // A profile's Groups tab: observed only when it is the current user's own list.
    {
        kind: 'groupList',
        file: 'components/dialogs/UserDialog/UserDialogGroupsTab.vue',
        in: 'getUserGroups',
        call: 'handleGroupList',
        argument: 'args'
    },
    {
        kind: 'groupList',
        file: 'components/dialogs/UserDialog/UserDialogGroupsTab.vue',
        in: 'getUserGroups',
        call: 'applyGroup',
        argument: 'group'
    },
    {
        kind: 'notification',
        file: 'stores/notification/index.js',
        in: 'fetchAllNotifications',
        call: 'handleNotification',
        argument: '{ json, params: { notificationId: json.id } }'
    },
    {
        kind: 'hiddenFriendRequest',
        file: 'stores/notification/index.js',
        in: 'fetchAllNotifications',
        call: 'handleNotification',
        argument: "{ json: { ...json, type: 'ignoredFriendRequest' }, params: { notificationId: json.id } }"
    },
    {
        kind: 'notificationV2',
        file: 'stores/notification/index.js',
        in: 'fetchAllNotifications',
        call: 'handleNotificationV2',
        argument: '{ json, params: { notificationId: json.id } }'
    },
    {
        kind: 'groupInstances',
        file: 'stores/updateLoop.js',
        in: 'updateLoop',
        call: 'handleGroupUserInstances',
        argument: 'args'
    }
];

const PIPELINE = 'a pipeline frame, which the server receives itself';

/** Calls that apply something other than an answer a client fetched through the server. */
const EXEMPT: (Site & { reason: string })[] = [
    ...[
        'content.user',
        'onlineJson',
        'activeJson',
        'offlineJson',
        'content.user',
        'jankLocationJson',
        'locationJson'
    ].map((argument) => ({
        file: 'services/websocket.js',
        in: 'handlePipeline',
        call: 'applyUser',
        argument,
        reason: PIPELINE
    })),
    {
        file: 'services/websocket.js',
        in: 'handlePipeline',
        call: 'applyCurrentUser',
        argument: 'content.user',
        reason: PIPELINE
    },
    {
        file: 'services/websocket.js',
        in: 'handlePipeline',
        call: 'applyGroup',
        argument: 'args.json',
        reason: PIPELINE
    },
    {
        file: 'services/websocket.js',
        in: 'handlePipeline',
        call: 'handleNotification',
        argument: '{ json: content, params: { notificationId: content.id } }',
        reason: PIPELINE
    },
    {
        file: 'services/websocket.js',
        in: 'handlePipeline',
        call: 'handleNotificationV2',
        argument: '{ json: content, params: { notificationId: content.id } }',
        reason: PIPELINE
    },
    {
        file: 'stores/notification/index.js',
        in: 'handleNotificationV2Update',
        call: 'handleNotificationV2',
        argument: '{ json, params: { notificationId } }',
        reason: 'an update a pipeline frame carries, merged locally'
    },
    {
        file: 'api/userCache.ts',
        in: 'getUserPreferCache',
        call: 'applyUser',
        argument: 'json',
        reason: "a stored copy from the server's user cache"
    },
    {
        file: 'stores/photon.js',
        in: 'parsePhotonUser',
        call: 'applyUser',
        argument:
            '{ ...ref, currentAvatarImageUrl: user.currentAvatarImageUrl, currentAvatarThumbnailImageUrl: user.currentAvatarThumbnailImageUrl }',
        reason: 'a user built from the game log'
    },
    {
        file: 'coordinators/userCoordinator.js',
        in: 'applyCurrentUser',
        call: 'applyUser',
        argument:
            '{ ageVerificationStatus: json.ageVerificationStatus, ageVerified: json.ageVerified, allowAvatarCopying: json.allowAvatarCopying, bannerColor: json.bannerColor, bannerType: json.bannerType, bannerUrl: json.bannerUrl, date_joined: json.date_joined, developerType: json.developerType, discordId: json.discordId, displayName: json.displayName, friendKey: json.friendKey, iconFrame: json.iconFrame, iconUrl: json.iconUrl, id: json.id, isEconomyCreator: json.isEconomyCreator, isFriend: json.isFriend, last_activity: json.last_activity, last_login: json.last_login, last_mobile: json.last_mobile, last_platform: json.last_platform, nameplateEffect: json.nameplateEffect, platform: json.platform, profileEffect: json.profileEffect, pronouns: json.pronouns, state: json.state, status: json.status, statusDescription: json.statusDescription, tags: json.tags, location, instanceId, worldId, travelingToLocation, travelingToInstance, travelingToWorld }',
        reason: 'the current user, copied into the user cache inside applyCurrentUser'
    },
    {
        file: 'api/group.ts',
        in: 'cancelGroupTransfer',
        call: 'applyGroup',
        argument: '{ id: params.groupId, transferTargetId: null }',
        reason: 'a partial object built locally'
    },
    {
        file: 'api/group.ts',
        in: 'uploadGroupNameplateImage',
        call: 'applyGroup',
        argument: '{ id: groupId, ...json }',
        reason: 'the reply to an image upload, which the proxy does not support'
    },
    {
        file: 'coordinators/groupCoordinator.js',
        in: 'applyGroupMember',
        call: 'applyGroup',
        argument: '{ id: json.groupId, myMember: groupMember }',
        reason: 'a partial object built locally from a member record'
    },
    {
        file: 'coordinators/groupCoordinator.js',
        in: 'loadCurrentUserGroups',
        call: 'applyGroup',
        argument: 'json',
        reason: 'the saved group list read at sign-in'
    },
    {
        file: 'coordinators/groupCoordinator.js',
        in: 'handleGroupRepresented',
        call: 'applyGroup',
        argument: 'json',
        reason: "a profile's represented group, applied only for the current user to set its representing flag, which the group list also carries"
    },
    {
        file: 'coordinators/groupCoordinator.js',
        in: 'handleGroupUserInstances',
        call: 'applyGroup',
        argument: 'group.json',
        reason: 'a group fetched while applying group instances, which only the server fetches'
    },
    {
        file: 'components/dialogs/GroupDialog/GroupEditDialog.vue',
        in: 'saveGroup',
        call: 'applyGroup',
        argument: 'args.json',
        reason: "the reply to the user's own create or save; the group's next fetch carries the change"
    },
    {
        file: 'coordinators/groupCoordinator.js',
        in: 'groupChange',
        call: 'handleNotification',
        argument: '{ json, params: { notificationId: json.id } }',
        reason: 'a notification built locally from a group change'
    },
    {
        file: 'stores/notification/gameLogNotifications.js',
        in: 'handleGameLogNotification',
        call: 'handleNotification',
        argument: '{ json, fromGameLog: true }',
        reason: 'a notification read from the game log'
    }
];

const NO_ROW = 'produces no row and drives no server behaviour';
const UI = 'a UI function';

/** Functions named `apply…` that need no observation, with the reason. */
const NOT_OBSERVED: Record<string, string> = {
    applyAvatar: NO_ROW,
    applyWorld: NO_ROW,
    applyInstance: NO_ROW,
    applyInstanceRef: NO_ROW,
    applyQueuedInstance: NO_ROW,
    applyFavorite: 'marks a cached object as a favourite; favourites are followed as requests, not objects',
    applyFavoriteCached: 'favourites are followed as requests, not objects',
    applyFavoriteGroup: 'favourites are followed as requests, not objects',
    applyGroupMember: 'a member record; its current-user part reaches applyGroup, listed as exempt',
    applyGroupEvent: NO_ROW,
    applyGroupLanguage: NO_ROW,
    applyPlayerModeration: NO_ROW,
    applyAvatarModeration: NO_ROW,
    applyNotification: 'called by handleNotification, which is followed',
    applyNotificationV2: 'called by handleNotificationV2, which is followed',
    applyUserProfileUpdate: 'called by applyPublicProfile, which is followed',
    applyPresenceLocation: 'called by applyCurrentUser, which is followed',
    applyPresenceGroups: 'called after the current user is applied, which is followed',
    applyUserMemo: 'a memo from the database',
    applyUserNote: 'puts a note on the cached user; the note row is written through the db target by whoever saved it',
    applyFriendLogFriendOrder: 'friend order from the database',
    applyFriendLogFriendOrderInReverse: 'friend order from the database',
    applyFriendOrderBackup: 'friend order from the database',
    applyUserDialogLocation: UI,
    applyUserLanguage: UI,
    applyUserTrustLevel: UI,
    applyWorldDialogInstances: UI,
    applyGroupDialogInstances: UI,
    applyFriendsListSearchChange: UI,
    applyAccessibleStatusClass: UI,
    applyAppCjkFontPack: UI,
    applyAppFontFamily: UI,
    applyCardScale: UI,
    applyCustomNavLayout: UI,
    applyTableDensity: UI,
    applyThemeColor: UI,
    applyThemeColorStyle: UI,
    applyThemeFonts: UI,
    applyThemeModeStyle: UI,
    applyAutoLoginDelay: UI,
    applyBoopLegacyHandling: UI,
    applySettingsAndRefresh: UI,
    applyForkRepoInfo: UI,
    applyForkRepoInput: UI,
    applyTiming: UI,
    applyOptionsFromFileName: UI,
    applyDrop: UI,
    applyTransforms: UI,
    applyFilter: UI,
    applyExcludeHours: UI,
    applySessionsSearchFilter: UI,
    applyAggregation: UI,
    applyGraph: UI,
    applyOverlapView: UI,
    applyEdgeCurvature: UI,
    applyCommunitySeparation: UI
};

type FoundCall = Site & { line: number };

function sourceFiles(root: string): string[] {
    return readdirSync(root, { recursive: true, encoding: 'utf8' })
        .map((name) => name.replaceAll('\\', '/'))
        .filter(
            (name) =>
                /\.(js|ts|vue)$/.test(name) &&
                !name.endsWith('.d.ts') &&
                !/\.(test|spec)\./.test(name) &&
                !name.split('/').includes('__tests__')
        );
}

/** A `.vue` file's script blocks, with everything else blanked so lines stay where they are. */
function scriptOf(text: string): string {
    let out = text.replace(/[^\n]/g, ' ');
    for (const match of text.matchAll(/(<script\b[^>]*>)([\s\S]*?)<\/script>/g)) {
        const start = match.index + match[1].length;
        out = out.slice(0, start) + match[2] + out.slice(start + match[2].length);
    }
    return out;
}

/** The nearest named function around `node`: a declaration, a method, or a function held by a variable or property. */
function enclosingName(node: ts.Node): string {
    for (let current = node.parent; current; current = current.parent) {
        if (
            (ts.isFunctionDeclaration(current) ||
                ts.isMethodDeclaration(current) ||
                ts.isFunctionExpression(current)) &&
            current.name
        ) {
            return current.name.getText();
        }
        if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && current.parent) {
            const holder = current.parent;
            if ((ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) && holder.name) {
                return holder.name.getText();
            }
        }
    }
    return '<module>';
}

function calleeName(call: ts.CallExpression): string | null {
    const callee = call.expression;
    if (ts.isIdentifier(callee)) {
        return callee.text;
    }
    return ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
}

/** Every call of a function named `apply…`, or of a followed handler, under `root`. */
export function scanApplyCalls(root: string = UPSTREAM_SRC): FoundCall[] {
    const found: FoundCall[] = [];
    for (const file of sourceFiles(root)) {
        const raw = readFileSync(path.join(root, file), 'utf8');
        const text = file.endsWith('.vue') ? scriptOf(raw) : raw;
        const kind = /\.(ts|vue)$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
        const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
        const visit = (node: ts.Node) => {
            if (ts.isCallExpression(node)) {
                const name = calleeName(node);
                if (name && (/^apply[A-Z]/.test(name) || FOLLOWED.includes(name))) {
                    found.push({
                        file,
                        in: enclosingName(node),
                        call: name,
                        argument: node.arguments.map((arg) => arg.getText().replace(/\s+/g, ' ')).join(', '),
                        line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
                    });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

const keyOf = (site: Site) => `${site.file} in ${site.in}: ${site.call}(${site.argument})`;

/** What is wrong between the calls found and the lists: each line names one site or function. */
export function checkApplyCalls(
    found: FoundCall[],
    lists: { observed: Site[]; exempt: Site[]; notObserved: Record<string, string> }
): string[] {
    const problems: string[] = [];
    const listed = new Map<string, number>();
    for (const site of [...lists.observed, ...lists.exempt]) {
        listed.set(keyOf(site), (listed.get(keyOf(site)) ?? 0) + 1);
    }
    const seenNames = new Set<string>();
    for (const call of found) {
        seenNames.add(call.call);
        if (!FOLLOWED.includes(call.call)) {
            if (!Object.hasOwn(lists.notObserved, call.call)) {
                problems.push(`${call.file}:${call.line} calls ${call.call}, which no list names`);
            }
            continue;
        }
        const key = keyOf(call);
        const left = listed.get(key) ?? 0;
        if (left === 0) {
            problems.push(`${call.file}:${call.line}: ${key} is neither observed nor exempt`);
        } else {
            listed.set(key, left - 1);
        }
    }
    for (const [key, left] of listed) {
        for (let i = 0; i < left; i++) {
            problems.push(`listed but not found: ${key}`);
        }
    }
    for (const name of Object.keys(lists.notObserved)) {
        if (!seenNames.has(name)) {
            problems.push(`${name} is listed as not observed but no longer called`);
        }
    }
    return problems;
}

const LISTS = { observed: OBSERVED, exempt: EXEMPT, notObserved: NOT_OBSERVED };

describe('REST observation contract', () => {
    const found = expectFound(scanApplyCalls(), 'apply calls in vrcx-patched/src');

    it('finds every followed function called', () => {
        const names = new Set(found.map((call) => call.call));
        for (const name of FOLLOWED) {
            expect(names.has(name), name).toBe(true);
        }
    });

    it('lists every apply call as observed, exempt or not observed, and nothing it no longer finds', () => {
        expect(checkApplyCalls(found, LISTS)).toEqual([]);
    });

    it('fails when an observed call site passes another argument', () => {
        const site = OBSERVED.find((entry) => entry.kind === 'hiddenFriendRequest');
        const edited = found.map((call) =>
            keyOf(call) === keyOf(site) ? { ...call, argument: '{ json, params: { notificationId: json.id } }' } : call
        );
        expect(checkApplyCalls(edited, LISTS)).toEqual([
            expect.stringContaining('is neither observed nor exempt'),
            `listed but not found: ${keyOf(site)}`
        ]);
    });

    it('fails on a call in no list, and on a listed name it no longer finds', () => {
        const extra = { file: 'stores/new.js', in: 'f', call: 'applyUser', argument: 'json', line: 1 };
        expect(checkApplyCalls([...found, extra], LISTS)).toEqual([
            'stores/new.js:1: stores/new.js in f: applyUser(json) is neither observed nor exempt'
        ]);
        const unnamed = { ...extra, call: 'applySomethingNew' };
        expect(checkApplyCalls([...found, unnamed], LISTS)).toEqual([
            'stores/new.js:1 calls applySomethingNew, which no list names'
        ]);
        const withoutWorld = found.filter((call) => call.call !== 'applyWorld');
        expect(checkApplyCalls(withoutWorld, LISTS)).toEqual([
            'applyWorld is listed as not observed but no longer called'
        ]);
    });

    it('fails closed on an empty scan', () => {
        expect(() => expectFound([], 'apply calls in vrcx-patched/src')).toThrow(/found no/);
        expect(checkApplyCalls([], LISTS).length).toBeGreaterThan(0);
    });
});
