/**
 * The settings table (`shared/protocol/settings-keys.ts`) against upstream's
 * initialisers: every key each initialiser reads is a row, an exclusion or a
 * restart setting; each row's getter and default are the initialiser's; a key
 * feeding several refs names a field set or an apply function; a row marked
 * `resetAtStart` still finds the reset; and each copied apply function and
 * rule still finds the initialiser lines it copies. A new setting, a changed
 * default or a changed initialiser fails here at the next sync.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
    SETTINGS_KEY_EXCLUSIONS,
    SETTINGS_KEYS,
    SETTINGS_NEEDS_RESTART,
    SETTINGS_SHAPELESS_JSON,
    type SettingsKeyRow,
    type SettingsStoreName
} from '../../../shared/protocol/settings-keys.ts';
import { APPLY_FUNCTIONS, FIELD_SET_KEYS, INITIALISER_LINES } from '../../../shared/settings/apply.ts';
import { EFFECTS_NOT_ON_SERVER, SERVER_EFFECT_KEYS } from '../../src/commit/settings-apply.ts';
import { expectFound, findFunction, findMemberCalls, parseUpstream, UPSTREAM_SRC } from './scan.ts';
import { asText } from '../../../shared/protocol/text.ts';

/** Each store's initialiser, by file, and the function to scan in it (the whole file when none). */
const INITIALISERS: Record<SettingsStoreName, { file: string; fn?: string }[]> = {
    generalSettings: [{ file: 'stores/settings/general.js' }],
    appearanceSettings: [
        { file: 'stores/settings/appearance.js' },
        { file: 'shared/utils/base/ui.js', fn: 'getThemeMode' }
    ],
    advancedSettings: [{ file: 'stores/settings/advanced.js' }],
    notificationsSettings: [{ file: 'stores/settings/notifications.js' }],
    discordPresenceSettings: [{ file: 'stores/settings/discordPresence.js' }],
    wristOverlaySettings: [{ file: 'stores/settings/wristOverlay.js' }],
    trayDotSettings: [{ file: 'stores/settings/trayDot.js' }],
    tempAutoAcceptSettings: [{ file: 'stores/settings/tempAutoAccept.js' }],
    vrcx: [{ file: 'stores/vrcx.js', fn: 'init' }],
    vrcxUpdater: [{ file: 'stores/vrcxUpdater.js' }],
    photon: [{ file: 'stores/photon.js', fn: 'initPhotonStates' }],
    avatarProvider: [{ file: 'stores/avatarProvider.js', fn: 'initAvatarProviderState' }]
};

const GETTERS = new Set(['getBool', 'getInt', 'getFloat', 'getString']);

type Read = { store: SettingsStoreName; key: string; getter: string; defaultText: string | null; where: string };

function readsOf(store: SettingsStoreName, file: string, fnName?: string): Read[] {
    const source = parseUpstream(file);
    const scope = fnName === undefined ? source : findFunction(source, fnName);
    if (scope === undefined) {
        throw new Error(`no ${fnName} in ${file}`);
    }
    const reads: Read[] = [];
    for (const { method, call } of findMemberCalls(scope, 'configRepository')) {
        const [keyArg, defaultArg] = call.arguments;
        if (!GETTERS.has(method) || keyArg === undefined || !ts.isStringLiteralLike(keyArg)) {
            continue;
        }
        reads.push({
            store,
            key: keyArg.text,
            getter: method,
            defaultText: defaultArg === undefined ? null : defaultArg.getText(source),
            where: `${file}${fnName ? ` ${fnName}` : ''}`
        });
    }
    return reads;
}

const READS = Object.entries(INITIALISERS).flatMap(([store, files]) =>
    files.flatMap(({ file, fn }) => readsOf(store as SettingsStoreName, file, fn))
);

const isListed = (list: Readonly<Record<string, string>>, key: string) =>
    Object.keys(list).some((entry) => (entry.endsWith('*') ? key.startsWith(entry.slice(0, -1)) : entry === key));

/** The default as the initialiser writes it, in the table's form. */
function defaultOf(text: string | null): unknown {
    if (text === null) {
        return null;
    }
    const collapsed = text.replace(/\s+/g, ' ').trim();
    const stringify = /^JSON\.stringify\((.*)\)$/s.exec(collapsed);
    if (stringify) {
        return stringify[1];
    }
    const toString = /^\((\d+)\)\.toString\(\)$/.exec(collapsed);
    if (toString) {
        return toString[1];
    }
    if (/^'.*'$|^".*"$/s.test(collapsed)) {
        return collapsed.slice(1, -1);
    }
    if (collapsed === 'true' || collapsed === 'false') {
        return collapsed === 'true';
    }
    if (/^-?\d+(\.\d+)?$/.test(collapsed)) {
        return Number(collapsed);
    }
    return collapsed;
}

/** Upstream's source with whitespace collapsed, for the copied-lines check. */
const collapse = (text: string) => text.replace(/\s+/g, ' ');

describe('the settings table', () => {
    it('finds the initialisers and their reads', () => {
        expect(expectFound(READS, 'configRepository reads in the settings initialisers').length).toBeGreaterThan(100);
        expect(expectFound(SETTINGS_KEYS as SettingsKeyRow[], 'settings rows').length).toBeGreaterThan(100);
    });

    it('has every key an initialiser reads as a row, an exclusion or a restart setting', () => {
        const unplaced = READS.filter(
            (read) =>
                !SETTINGS_KEYS.some((row) => row.key === read.key) &&
                !isListed(SETTINGS_KEY_EXCLUSIONS, read.key) &&
                !isListed(SETTINGS_NEEDS_RESTART, read.key)
        ).map((read) => `${read.key} (${read.where})`);
        expect(unplaced).toEqual([]);
    });

    it("reads each row with its initialiser's getter and default", () => {
        const wrong: string[] = [];
        for (const row of SETTINGS_KEYS) {
            const reads = READS.filter((read) => read.key === row.key && read.store === row.store);
            if (reads.length === 0) {
                wrong.push(`${row.key}: no initialiser of ${row.store} reads it`);
                continue;
            }
            const matching = reads.some(
                (read) => read.getter === row.parse.getter && defaultOf(read.defaultText) === row.parse.default
            );
            if (!matching) {
                const seen = reads.map((read) => `${read.getter}(${read.defaultText})`).join(', ');
                wrong.push(`${row.key}: table ${row.parse.getter}(${asText(row.parse.default)}), initialiser ${seen}`);
            }
        }
        expect(wrong).toEqual([]);
    });

    it('names a field set or an apply function for a key that feeds several refs', () => {
        const unnamed = SETTINGS_KEYS.filter(
            (row) => row.fields.length > 1 && row.apply === null && !FIELD_SET_KEYS.includes(row.key.toLowerCase())
        ).map((row) => row.key);
        expect(unnamed).toEqual([]);
        const missing = SETTINGS_KEYS.filter((row) => row.apply !== null && !(row.apply in APPLY_FUNCTIONS)).map(
            (row) => row.key
        );
        expect(missing).toEqual([]);
    });

    it("expects the initialiser's reset for a row marked resetAtStart", () => {
        const reset = SETTINGS_KEYS.filter((row) => row.resetAtStart);
        expect(reset.map((row) => row.key)).toEqual(['VRCX_trustColor']);
        const appearance = collapse(readFileSync(path.join(UPSTREAM_SRC, 'stores/settings/appearance.js'), 'utf8'));
        // Fails if upstream starts keeping the stored colours: the key is then reconsidered.
        expect(appearance).toContain(
            "if (trustColorConfig !== JSON.stringify(TRUST_COLOR_DEFAULTS)) { await configRepository.setString('VRCX_trustColor', JSON.stringify(TRUST_COLOR_DEFAULTS)); } trustColor.value = { ...TRUST_COLOR_DEFAULTS };"
        );
    });

    it('still finds the initialiser lines each apply function and rule copies', () => {
        const gone: string[] = [];
        for (const [name, { file, lines }] of Object.entries(INITIALISER_LINES)) {
            const source = collapse(readFileSync(path.join(UPSTREAM_SRC, file), 'utf8'));
            for (const line of lines) {
                if (!source.includes(collapse(line))) {
                    gone.push(`${name}: ${file}: ${line}`);
                }
            }
        }
        expect(gone).toEqual([]);
        for (const name of Object.keys(APPLY_FUNCTIONS)) {
            expect(INITIALISER_LINES, `the lines ${name} copies`).toHaveProperty(name);
        }
    });

    it('gives every JSON row a shape, unless upstream normalises whatever it reads', () => {
        const unshaped = SETTINGS_KEYS.filter(
            (row) => row.type === 'json' && row.shape === undefined && !SETTINGS_SHAPELESS_JSON.includes(row.key)
        ).map((row) => row.key);
        expect(unshaped).toEqual([]);
    });

    it('decides for each effect whether the server runs it', () => {
        const withEffect = SETTINGS_KEYS.filter((row) => row.effect !== null).map((row) => row.key.toLowerCase());
        const undecided = withEffect.filter(
            (key) => !SERVER_EFFECT_KEYS.includes(key) && !(key in EFFECTS_NOT_ON_SERVER)
        );
        expect(undecided).toEqual([]);
        const stale = [...SERVER_EFFECT_KEYS, ...Object.keys(EFFECTS_NOT_ON_SERVER)].filter(
            (key) => !withEffect.includes(key)
        );
        expect(stale).toEqual([]);
    });
});
