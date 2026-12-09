import { afterEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import UnavailableEntityNotice from '../UnavailableEntityNotice.vue';

vi.mock('vue-i18n', () => ({
    useI18n: () => ({
        t: (key, params) => (params ? `${key}(${Object.values(params).join(',')})` : key)
    })
}));
vi.mock('../../../shared/utils', () => ({ timeAgo: () => '3 days' }));

let wrapper;

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
});

const render = (entity, kind = 'group') => {
    wrapper = mount(UnavailableEntityNotice, { props: { entity, kind } });
    return wrapper;
};

describe('UnavailableEntityNotice', () => {
    test('shows nothing for an entity VRChat answered for', () => {
        expect(render({ id: 'grp_a', $unavailable: false }).text()).toBe('');
        expect(render({ id: 'grp_a' }).text()).toBe('');
        expect(render(null).text()).toBe('');
    });

    test('says a stored copy is the last one the server saved', () => {
        const text = render({ id: 'wrld_a', $unavailable: true, $lastFetch: 1 }, 'world').text();

        expect(text).toContain('dialog.unavailable_entity.title');
        expect(text).toContain('dialog.unavailable_entity.world');
        expect(text).toContain('dialog.unavailable_entity.stored(3 days)');
    });

    test('says a copy rebuilt from history is missing details', () => {
        const text = render({ id: 'grp_a', $unavailable: true, $rebuiltFromHistory: true, $lastFetch: 1 }).text();

        expect(text).toContain('dialog.unavailable_entity.group');
        expect(text).toContain('dialog.unavailable_entity.rebuilt(3 days)');
    });

    test('leaves out the time when the copy has none', () => {
        const text = render({ id: 'avtr_a', $unavailable: true, $rebuiltFromHistory: true }, 'avatar').text();

        expect(text).toContain('dialog.unavailable_entity.rebuilt_no_time');
    });
});
