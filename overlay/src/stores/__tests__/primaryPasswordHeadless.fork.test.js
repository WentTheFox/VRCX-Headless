/**
 * Fork (VRCX-Headless): a client of a headless server cannot turn the primary
 * password on. If it could, upstream's setPrimaryPassword would encrypt each
 * saved password the client holds (the server's placeholder, not the real
 * one) and write the result back as a newly typed password, for the server
 * to store in place of the real one.
 *
 * Every path into that encryption needs the store's enablePrimaryPassword to
 * read true. A headless server always answers it as false and drops writes to
 * it (server/test/rpc.test.ts), and the only switch that turns it on is
 * disabled while it is off. These checks fail if an upstream sync opens
 * another way in: the server would then store the encrypted placeholders.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

// Vitest runs from vrcx-patched/; import.meta.url is not a file URL under jsdom.
const SRC = join(process.cwd(), 'src');

function sourceFiles(dir) {
    return readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
            return name === '__tests__' || name === 'node_modules' ? [] : sourceFiles(path);
        }
        return /\.(js|ts|vue)$/.test(name) && !/\.test\.[jt]s$/.test(name) ? [path] : [];
    });
}

const files = sourceFiles(SRC).map((path) => ({
    path: relative(SRC, path).replaceAll('\\', '/'),
    text: readFileSync(path, 'utf8')
}));

/** The files outside tests that match `pattern`. */
const filesMatching = (pattern) =>
    files
        .filter(({ text }) => pattern.test(text))
        .map(({ path }) => path)
        .sort();

const authSource = files.find(({ path }) => path === 'stores/auth.js').text;

/** The source of an auth store function, up to the next function. */
function authFunction(name) {
    const start = authSource.search(new RegExp(`(async )?function ${name}\\(`));
    expect(start, `${name} is in stores/auth.js`).toBeGreaterThan(-1);
    const next = authSource.slice(start + 1).search(/\n {4}(async )?function /);
    return authSource.slice(start, next === -1 ? undefined : start + 1 + next);
}

describe('a headless client cannot turn the primary password on', () => {
    test('the Settings switch is disabled while the primary password is off', () => {
        const template = files.find(({ path }) => path === 'views/Settings/components/Tabs/AdvancedTab.vue').text;
        const switchTag = /<Switch\b[^>]*@update:modelValue="enablePrimaryPasswordChange"[^>]*\/>/.exec(template);
        expect(switchTag, 'the primary password switch').not.toBeNull();
        expect(switchTag[0]).toContain(':disabled="!enablePrimaryPassword"');
    });

    test('that switch is the only caller of enablePrimaryPasswordChange', () => {
        expect(filesMatching(/\benablePrimaryPasswordChange\b/)).toEqual([
            'stores/auth.js',
            'views/Settings/components/Tabs/AdvancedTab.vue'
        ]);
    });

    test('only enablePrimaryPasswordChange opens the dialog that calls setPrimaryPassword', () => {
        expect(filesMatching(/\bsetPrimaryPassword\b/)).toEqual([
            'stores/auth.js',
            'views/Settings/dialogs/PrimaryPasswordDialog.vue'
        ]);
        expect(authSource.match(/enablePrimaryPasswordDialog\.value\.visible = true/g)).toHaveLength(1);
        expect(authFunction('enablePrimaryPasswordChange')).toContain(
            'enablePrimaryPasswordDialog.value.visible = true'
        );
    });

    test('nothing else sets the primary password on in the store', () => {
        const turnsOn = /setEnablePrimaryPassword\(true\)/g;
        expect(filesMatching(turnsOn)).toEqual(['stores/auth.js']);
        // Each one is in enablePrimaryPasswordChange, restoring "on" after a
        // failed attempt to turn it off, so it needs the setting on already.
        const inChange = authFunction('enablePrimaryPasswordChange').match(turnsOn) ?? [];
        expect(inChange.length).toBeGreaterThan(0);
        expect(authSource.match(turnsOn)).toHaveLength(inChange.length);
    });

    test('every encryption of a saved password needs the setting on', () => {
        expect(filesMatching(/\bsecurity\.encrypt\(/)).toEqual(['stores/auth.js']);
        expect(authSource.match(/\bsecurity\.encrypt\(/g)).toHaveLength(2);
        expect(authFunction('setPrimaryPassword')).toMatch(
            /if \(advancedSettingsStore\.enablePrimaryPassword\)[\s\S]*security\.encrypt\(/
        );
        // The other is the login form's save, behind the same setting.
        const loginSave = authSource.indexOf('await security.encrypt(loginForm.value.password');
        const guard = authSource.lastIndexOf(
            'if (loginForm.value.saveCredentials && advancedSettingsStore.enablePrimaryPassword)',
            loginSave
        );
        expect(loginSave).toBeGreaterThan(-1);
        expect(guard).toBeGreaterThan(-1);
        expect(loginSave - guard).toBeLessThan(1500);
    });
});
