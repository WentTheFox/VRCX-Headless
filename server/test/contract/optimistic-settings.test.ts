/**
 * A setting the fork's own code shows as changed before the server has
 * stored it must go back to the stored value when the write fails or is
 * refused, or the control keeps showing a value nobody stored. The fork's
 * Settings controls do that through `createOptimisticSetting`
 * (`overlay/src/shared/utils/optimisticSetting.js`).
 *
 * This test finds every settings write (`configRepository.set…` or
 * `.remove…`) in the fork's files inside upstream's tree and fails on one
 * not listed below with how a failed write is handled: a new optimistic
 * setting written without the helper, which would show a value the server
 * never stored.
 *
 * The lines the fork's patches add to upstream's files are scanned too,
 * from the patch files, as text: a patch adds fragments of a file, which do
 * not parse on their own. Each is named by its patch and the key it writes.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { expectFound, lineOf } from './scan.ts';

const OVERLAY_SRC = path.resolve(import.meta.dirname, '../../../overlay/src');
const PATCHES = path.resolve(import.meta.dirname, '../../../patches');

const UPSTREAM_TOGGLE =
    "a toggle written as upstream's own neighbouring toggles are, without waiting: a failed write is an unhandled " +
    "rejection, which the clients' catch-all shows as a toast, and the toggle stays as clicked until the next load";
const NOT_AN_EDIT = 'not a value a person edits on screen: awaited by its caller, whose failure handling applies';

/** Each settings write a patch adds, as `<patch>#<key>`, and how a failed write leaves what is shown. */
const PATCH_WRITES: Record<string, string> = {
    "friends-and-users/status-instead-of-private.patch#'VRCX_showStatusInsteadOfPrivate'": UPSTREAM_TOGGLE,
    "notifications/persistent-invite-notifications.patch#'VRCX_persistentInviteToast'": UPSTREAM_TOGGLE,
    "startup-and-host-os/start-with-steamvr.patch#'VRCX_startWithSteamVR'": UPSTREAM_TOGGLE,
    "startup-and-host-os/device-setting-overrides.patch#'VRCX_StartAtWindowsStartup'": UPSTREAM_TOGGLE,
    "other-features/automatic-vrchat-settings-backup.patch#'VRCX_VRChatRegistryBackups'": NOT_AN_EDIT,
    "other-features/automatic-vrchat-settings-backup.patch#'VRCX_VRChatRegistryLastRestoreCheck'": NOT_AN_EDIT,
    "other-features/automatic-vrchat-settings-backup.patch#'VRCX_VRChatRegistryLastBackupDate'": NOT_AN_EDIT,
    'updater/changelog-dialog.patch#SEEN_FORK_KEY': 'which change log entries were seen; not shown as a setting',
    'updater/changelog-dialog.patch#SEEN_UPSTREAM_KEY': 'which change log entries were seen; not shown as a setting'
};

function patchFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? patchFiles(full) : entry.name.endsWith('.patch') ? [full] : [];
    });
}

/** The settings writes the patches add, by patch and the key's text. */
function patchWrites(): string[] {
    return patchFiles(PATCHES).flatMap((file) => {
        const rel = path.relative(PATCHES, file).split(path.sep).join('/');
        return readFileSync(file, 'utf8')
            .split(/\r?\n/)
            .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
            .flatMap((line) =>
                [...line.matchAll(/configRepository\.(?:set|remove)\w*\(\s*([^,)]+)/g)].map(
                    (match) => `${rel}#${match[1].trim()}`
                )
            );
    });
}

/**
 * Each fork function that writes a setting, as `<file>#<function>`, and how a
 * failed write leaves what is shown.
 */
const WRITES: Record<string, string> = {
    'stores/settings/tempAutoAccept.js#write':
        'createOptimisticSetting: the stored hours are read back and shown after a failed write',
    'stores/settings/trayDot.js#write':
        'createOptimisticSetting: the stored rules are read back and shown after a failed write',
    'stores/vrcxUpdaterFork.js#setForkUpdateRepo':
        'puts the previous repository back and shows the refusal; Settings saves the field only on submit',
    'stores/currentInstance.js#publish':
        'not a person’s edit: the snapshot publisher logs a failed write and the next change writes it again'
};

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : sourceFiles(full);
        }
        return /\.(js|vue)$/.test(entry.name) && !entry.name.endsWith('.test.js') ? [full] : [];
    });
}

/** The script of a `.vue` file, or the whole of a `.js` file. */
function scriptOf(file: string): string {
    const text = readFileSync(file, 'utf8');
    if (!file.endsWith('.vue')) {
        return text;
    }
    return [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
}

/** The name of the function a node is in: its declaration's, its variable's or its property's. */
function enclosingName(node: ts.Node): string {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
        if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) {
            return at.name?.getText() ?? '<anonymous>';
        }
        if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
            const holder = at.parent;
            if ((ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) && holder.name) {
                return holder.name.getText();
            }
            if (ts.isCallExpression(holder)) {
                continue;
            }
            return '<anonymous>';
        }
    }
    return '<module>';
}

function settingsWrites(): { site: string; line: string }[] {
    const found: { site: string; line: string }[] = [];
    for (const file of sourceFiles(OVERLAY_SRC)) {
        const source = ts.createSourceFile(file, scriptOf(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
        const rel = path.relative(OVERLAY_SRC, file).split(path.sep).join('/');
        const visit = (node: ts.Node) => {
            if (
                ts.isCallExpression(node) &&
                ts.isPropertyAccessExpression(node.expression) &&
                ts.isIdentifier(node.expression.expression) &&
                node.expression.expression.text === 'configRepository' &&
                /^(set|remove)/.test(node.expression.name.text)
            ) {
                found.push({ site: `${rel}#${enclosingName(node)}`, line: `${rel}:${lineOf(node)}` });
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

describe("the fork's settings writes", () => {
    // Passing proves every settings write in the fork's files has a recorded answer for a failed write, and that
    // the list names no write that is gone.
    it('each say how a failed write leaves what is shown', () => {
        const writes = expectFound(settingsWrites(), 'settings writes in overlay/src');
        const unlisted = writes.filter((write) => !(write.site in WRITES)).map((write) => write.line);
        expect(unlisted, 'add each to WRITES with how a failed write is handled').toEqual([]);
        const sites = new Set(writes.map((write) => write.site));
        expect(Object.keys(WRITES).filter((site) => !sites.has(site))).toEqual([]);
    });

    // Passing proves every settings write a patch adds to upstream's files has a recorded answer for a failed
    // write, and that the list names no write that is gone.
    it('added by patches each say how a failed write leaves what is shown', () => {
        const writes = expectFound(patchWrites(), 'settings writes added by patches');
        expect(
            writes.filter((write) => !(write in PATCH_WRITES)),
            'add each to PATCH_WRITES with how a failed write is handled'
        ).toEqual([]);
        expect(Object.keys(PATCH_WRITES).filter((write) => !writes.includes(write))).toEqual([]);
    });
});
