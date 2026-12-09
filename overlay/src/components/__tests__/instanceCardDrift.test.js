import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

// The "current instance" card is laid out in exactly one place, InstanceCard.vue,
// and rendered by both the profile tab and the Current Instance page. Once, an
// upstream sync restyled the profile's inline copy while the page's hand-copied
// version silently kept the old layout: nothing conflicted and nothing failed.
//
// If this fails after an upstream merge, git has probably re-inlined upstream's
// version of the card into UserDialogInfoTab.vue. Port that change into
// InstanceCard.vue instead, and keep the tab rendering <InstanceCard>.
const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const CARD_PIECES = ['InstanceUserList', 'InstanceCategory', 'InstanceName', 'InstanceCreator', 'InstanceGroup'];

describe('the current instance card has a single layout', () => {
    for (const [name, path] of [
        ['the profile info tab', '../dialogs/UserDialog/UserDialogInfoTab.vue'],
        ['the Current Instance page', '../../views/CurrentInstance/CurrentInstance.vue']
    ]) {
        test(`${name} renders <InstanceCard> and does not lay the card out itself`, () => {
            const template = source(path).split('<script')[0];
            expect(template).toContain('<InstanceCard');
            for (const piece of CARD_PIECES) {
                expect(template, `${piece} belongs inside InstanceCard.vue`).not.toContain(`<${piece}`);
            }
        });
    }

    test('InstanceCard.vue is what composes the pieces', () => {
        const template = source('../InstanceCard.vue').split('<script')[0];
        for (const piece of [...CARD_PIECES, 'InstanceInfo', 'InstanceActionBar']) {
            expect(template).toContain(`<${piece}`);
        }
    });
});
