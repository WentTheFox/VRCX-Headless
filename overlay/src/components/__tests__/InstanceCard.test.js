import { mount } from '@vue/test-utils';
import { describe, expect, test, vi } from 'vitest';

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));
vi.mock('../../coordinators/worldCoordinator', () => ({ showWorldDialog: vi.fn() }));
vi.mock('../../stores', () => ({ useGalleryStore: () => ({ showFullscreenImageDialog: vi.fn() }) }));
vi.mock('../../shared/utils', () => ({ isRealInstance: (tag) => String(tag).startsWith('wrld_') }));

const { default: InstanceCard } = await import('../InstanceCard.vue');

const stubs = {
    InstanceInfo: true,
    InstanceActionBar: true,
    InstanceCategory: true,
    InstanceName: true,
    InstanceCreator: true,
    InstanceGroup: true,
    InstanceUserList: true
};

const location = { tag: 'wrld_a:1', worldId: 'wrld_a', shortName: '', userId: '', groupId: '' };

describe('InstanceCard', () => {
    test('lays out the same children the profile card always had', () => {
        const wrapper = mount(InstanceCard, {
            props: { location, instance: { world: { name: 'W' } } },
            global: { stubs }
        });
        for (const tag of [
            'instance-info-stub',
            'instance-action-bar-stub',
            'instance-category-stub',
            'instance-name-stub',
            'instance-user-list-stub'
        ]) {
            expect(wrapper.find(tag).exists(), tag).toBe(true);
        }
        expect(wrapper.text()).toContain('W');
    });

    test('shows the creator, or the group when there is no creator', () => {
        const withCreator = mount(InstanceCard, {
            props: { location: { ...location, userId: 'usr_a', groupId: 'grp_a' } },
            global: { stubs }
        });
        expect(withCreator.find('instance-creator-stub').exists()).toBe(true);
        expect(withCreator.find('instance-group-stub').exists()).toBe(false);

        const withGroup = mount(InstanceCard, {
            props: { location: { ...location, groupId: 'grp_a' } },
            global: { stubs }
        });
        expect(withGroup.find('instance-group-stub').exists()).toBe(true);
    });

    test('a private or offline location has no instance details', () => {
        const wrapper = mount(InstanceCard, {
            props: { location: { tag: 'private', isPrivate: true } },
            global: { stubs }
        });
        expect(wrapper.find('instance-info-stub').exists()).toBe(false);
        expect(wrapper.find('instance-action-bar-stub').exists()).toBe(false);
        expect(wrapper.text()).toContain('location.private');
    });

    test('forwards the fork hooks: players for the pill, and lazy-load events from the user list', async () => {
        const players = [{ userId: 'usr_a' }];
        const wrapper = mount(InstanceCard, {
            props: { location, players, observeUsers: true },
            global: { stubs }
        });
        expect(wrapper.findComponent({ name: 'InstanceInfo' }).props('players')).toEqual(players);
        expect(wrapper.findComponent({ name: 'InstanceUserList' }).props('observe')).toBe(true);

        wrapper.findComponent({ name: 'InstanceUserList' }).vm.$emit('visible', 'usr_a');
        expect(wrapper.emitted('user-visible')).toEqual([['usr_a']]);
    });
});
