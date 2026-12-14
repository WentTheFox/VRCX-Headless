/**
 * Every config key the server's code writes, its own and the upstream stores
 * it runs, has a decided fate on the sync channel: server-only (never sent),
 * written only by the server, on the publish allow-list (sent to every
 * client), or listed here as kept on the server. A new key a sync brings in
 * fails here until it is placed, so the server never starts publishing a
 * secret, nor keeps a setting from clients without anyone deciding it.
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { isKeyListed, PUBLISH_ALLOW_LIST } from '../../src/config-sync.ts';
import { SERVER_ONLY_CONFIG_KEYS, SERVER_WRITTEN_CONFIG_PREFIXES } from '../../src/rpc-access.ts';
import { expectFound, lineOf, parseSource, UPSTREAM_SRC } from './scan.ts';

const SERVER_SRC = path.resolve(import.meta.dirname, '../../src');

/** Upstream's directories the server's store graph loads; views and components are a client's alone. */
const UPSTREAM_DIRS = ['stores', 'coordinators', 'services', 'shared', 'plugins', 'workers'];

/** Keys the server writes and deliberately does not publish, with why. A key ending in `*` is a prefix. */
const KEPT_ON_SERVER: Record<string, string> = {
    savedCredentials: 'rewritten hourly with the session cookies; a client re-reads its redacted copy',
    lastUserLoggedIn: "the server's own sign-in",
    VRCX_branch: "each process's own build, not a person's choice",
    VRCX_lastVRCXVersion: "each process's own version",
    VRCX_id: 'an install id',
    'VRCX_currentUserGroups_*': 'a cache every client derives itself',
    'friendLogInit_*': 'set-up marker, read by clients when they need it',
    'VRCX_friendOrder_*': 'data the friend store keeps',
    VRCX_VRChatRegistryBackups: "the registry backups, read by the desktop's dialog when it opens",
    VRCX_VRChatRegistryLastBackupDate: 'read by the backup check',
    VRCX_VRChatRegistryLastRestoreCheck: 'read by the restore check',
    VRCX_lastGameOfflineAt: 'game state the server keeps',
    VRCX_tempAutoAccept: 'sent as its own `changed` set, not as a config key',
    VRCX_statusPresets: 'read when the status dialog opens',
    VRCX_currentInstanceSnapshot: 'the current-instance snapshot, which clients apply as a live setting',
    VRCX_feedTableFilters: 'view state, rewritten unchanged at every sign-in',
    VRCX_feedTableVIPFilter: 'view state, rewritten unchanged at every sign-in',
    VRCX_feedTableExcludedUsers: 'view state, rewritten unchanged at every sign-in',
    VRCX_navWidth: 'an old key the appearance initialiser removes',
    VRCX_queueReadyAlarm: 'an old key a migration removes',
    VRCX_CloseToTray: 'an old key a migration removes',
    'orderFriendGroup*': 'old sort keys a migration removes',
    orderFriendsGroupStatus: 'an old sort key a migration removes',
    VRCX_avatarRemoteDatabaseProvider: 'an old key a migration removes',
    VRCX_photonLoggingEnabled: 'written and never read',
    VRCXHeadless_ActivitySessionRules: "the activity cache's rule version",
    enablePrimaryPassword: 'clients read it as off, and the server never turns it on',
    VRCX_enableCustomEndpoint: 'needs a restart; the server has no login form to change it from',
    VRCX_forkUpdateRepo: "the desktop updater's repository, which the operator sets",
    VRCX_showVrcEmojis: 'view state: the gallery tab',
    VRCX_showVrcStickers: 'view state: the gallery tab',
    VRCX_gameLogTableFilters: 'view state, rewritten by the game log lookup',
    VRCX_gameLogTableVIPFilter: 'view state, rewritten by the game log lookup',
    VRCX_gameLogViewMode: 'view state',
    VRCX_themeColor: 'the theme module is aliased on the server, so it never writes this there',
    VRCX_dashboardConfigs: 'read when the dashboard opens',
    'vrcx:table:*': "view state, moved from a client's localStorage",
    'reka:*': "view state, moved from a client's localStorage",
    VRCX_MutualGraphExcludedFriends: "view state, moved from a client's localStorage"
};

type Found = { key: string; prefix: boolean; at: string };

/**
 * Writes of whatever key they find, which decide no key's fate: the start-up removal of values stored as
 * "[object Object]" (`config-repair.ts`), which no key can mean. By file and call.
 */
const ANY_KEY_REMOVALS = new Set(['config-repair.ts handle.configRepository.remove(key)']);

/** Writes whose key the scan cannot follow, by file and key expression, with the keys they write. */
const BY_HAND: Record<string, string[]> = {
    // `src/shared/constants/dashboard.js`
    'dashboard.js DASHBOARD_STORAGE_KEY': ['VRCX_dashboardConfigs'],
    // The one-off move of old localStorage keys, in a client's start-up.
    'interopApi.js key': ['vrcx:table:*', 'reka:*', 'VRCX_MutualGraphExcludedFriends']
};

/** The key a write names: a string, a template's fixed start, or a constant in the same file. */
function keyOf(
    node: ts.Expression,
    constants: Map<string, { key: string; prefix: boolean }>
): { key: string; prefix: boolean } | null {
    if (ts.isStringLiteralLike(node)) {
        return { key: node.text, prefix: false };
    }
    if (ts.isTemplateExpression(node) && node.head.text.length > 0) {
        return { key: node.head.text, prefix: true };
    }
    if (ts.isIdentifier(node) && constants.has(node.text)) {
        return constants.get(node.text);
    }
    return null;
}

function scanFile(filePath: string, found: Found[], unresolved: string[]) {
    const source = parseSource(filePath);
    const constants = new Map<string, { key: string; prefix: boolean }>();
    const collect = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
            if (ts.isStringLiteralLike(node.initializer)) {
                constants.set(node.name.text, { key: node.initializer.text, prefix: false });
            } else if (ts.isTemplateExpression(node.initializer) && node.initializer.head.text.length > 0) {
                constants.set(node.name.text, { key: node.initializer.head.text, prefix: true });
            }
        }
        ts.forEachChild(node, collect);
    };
    collect(source);
    const visit = (node: ts.Node) => {
        if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            /^(set(String|Bool|Int|Float|Object|Array)|remove)$/.test(node.expression.name.text) &&
            node.expression.expression.getText(source).endsWith('configRepository')
        ) {
            const at = `${path.relative(path.resolve(UPSTREAM_SRC, '../..'), filePath)}:${lineOf(node)}`;
            const first = node.arguments[0];
            const key = first ? keyOf(first, constants) : null;
            const byHand = BY_HAND[`${path.basename(filePath)} ${first?.getText(source)}`];
            if (ANY_KEY_REMOVALS.has(`${path.basename(filePath)} ${node.getText(source)}`)) {
                // Not a key of its own; see ANY_KEY_REMOVALS.
            } else if (key !== null) {
                found.push({ ...key, at });
            } else if (byHand !== undefined) {
                found.push(
                    ...byHand.map((entry) => ({ key: entry.replace(/\*$/, ''), prefix: entry.endsWith('*'), at }))
                );
            } else {
                unresolved.push(`${at} ${node.getText(source).slice(0, 120)}`);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
}

function listFiles(root: string, pattern: RegExp): string[] {
    return readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter((name) => pattern.test(name) && !/\.test\.[jt]s$/.test(name))
        .map((name) => path.join(root, name));
}

function serverWrites(): { found: Found[]; unresolved: string[] } {
    const found: Found[] = [];
    const unresolved: string[] = [];
    for (const file of listFiles(SERVER_SRC, /\.ts$/)) {
        scanFile(file, found, unresolved);
    }
    for (const dir of UPSTREAM_DIRS) {
        for (const file of listFiles(path.join(UPSTREAM_SRC, dir), /\.[jt]s$/)) {
            scanFile(file, found, unresolved);
        }
    }
    return { found, unresolved };
}

function placed(key: string): boolean {
    return (
        SERVER_ONLY_CONFIG_KEYS.some((serverOnly) => serverOnly.toLowerCase() === key.toLowerCase()) ||
        SERVER_WRITTEN_CONFIG_PREFIXES.some((prefix) => key.toLowerCase().startsWith(prefix)) ||
        isKeyListed(PUBLISH_ALLOW_LIST, key) ||
        isKeyListed(Object.keys(KEPT_ON_SERVER), key)
    );
}

describe('config keys the server writes', () => {
    it('each have a decided fate on the sync channel', () => {
        const { found, unresolved } = serverWrites();
        expectFound(found, 'config writes in the server or the stores it runs');
        expect(unresolved).toEqual([]);
        // Fail closed if the scan stops seeing upstream's writes.
        expect(found.length).toBeGreaterThan(100);
        const unplaced = found.filter((write) => !placed(write.key)).map((write) => `${write.key} (${write.at})`);
        expect(unplaced).toEqual([]);
    });

    it('keep their process and account keys off the publish allow-list', () => {
        for (const key of ['VRCX_branch', 'VRCX_lastVRCXVersion', 'savedCredentials', 'VRCX_currentUserGroups_usr_1']) {
            expect(isKeyListed(PUBLISH_ALLOW_LIST, key), key).toBe(false);
        }
        for (const key of SERVER_ONLY_CONFIG_KEYS) {
            expect(isKeyListed(PUBLISH_ALLOW_LIST, key), key).toBe(false);
        }
    });
});
