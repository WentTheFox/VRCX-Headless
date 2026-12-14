import { reactive } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import MobileTabBar from '../MobileTabBar.vue';

const state = vi.hoisted(() => ({ route: { name: 'feed' }, ui: null }));

vi.mock('vue-i18n', () => ({ useI18n: () => ({ t: (key) => key }) }));
vi.mock('vue-router', () => ({ useRoute: () => state.route }));
vi.mock('../../../stores', () => ({ useUiStore: () => state.ui }));

let wrapper;

function mountBar(view = 'page') {
    wrapper = mount(MobileTabBar, { props: { view } });
    return wrapper;
}

const tab = (key) => wrapper.get(`[data-tab="${key}"]`);

beforeEach(() => {
    state.route = reactive({ name: 'feed' });
    state.ui = reactive({
        notifiedMenus: [],
        getMenuDotColor: vi.fn((menus) => (menus.length > 0 ? 'rgb(1, 2, 3)' : null))
    });
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
});

describe('MobileTabBar', () => {
    it('shows the five destinations, with More last', () => {
        mountBar();
        expect(wrapper.findAll('[data-tab]').map((el) => el.attributes('data-tab'))).toEqual([
            'feed',
            'friends',
            'notification',
            'search',
            'more'
        ]);
    });

    it('tells the layout which tab was tapped', async () => {
        mountBar();
        await tab('search').trigger('click');
        await tab('friends').trigger('click');
        await tab('more').trigger('click');
        expect(wrapper.emitted('select').map(([chosen]) => chosen.key)).toEqual(['search', 'friends', 'more']);
        expect(wrapper.emitted('select')[0][0]).toMatchObject({ view: 'page', route: 'search' });
    });

    it('marks the routed page current while the page shows, and Friends while the friends panel does', async () => {
        mountBar('page');
        expect(tab('feed').attributes('aria-current')).toBe('page');
        expect(tab('friends').attributes('aria-current')).toBeUndefined();

        state.route.name = 'search';
        await wrapper.vm.$nextTick();
        expect(tab('search').attributes('aria-current')).toBe('page');
        expect(tab('feed').attributes('aria-current')).toBeUndefined();

        await wrapper.setProps({ view: 'friends' });
        expect(tab('friends').attributes('aria-current')).toBe('page');
        expect(tab('search').attributes('aria-current')).toBeUndefined();
    });

    describe('unread dots', () => {
        it('shows none while no menu has something new', () => {
            mountBar();
            expect(wrapper.findAll('[data-testid="tab-dot"]')).toHaveLength(0);
            expect(wrapper.findAll('.sr-only')).toHaveLength(0);
        });

        it("shows upstream's dot on Notification, in the colour its rules give it, with text for a screen reader", async () => {
            mountBar();
            state.ui.notifiedMenus = ['notification'];
            await wrapper.vm.$nextTick();

            const dot = tab('notification').get('[data-testid="tab-dot"]');
            expect(dot.attributes('style')).toContain('rgb(1, 2, 3)');
            expect(tab('notification').get('.sr-only').text()).toBe('mobile.tab_bar.unread');
            expect(state.ui.getMenuDotColor).toHaveBeenCalledWith(['notification']);
            expect(tab('feed').find('[data-testid="tab-dot"]').exists()).toBe(false);
            expect(tab('more').find('[data-testid="tab-dot"]').exists()).toBe(false);
        });

        it('puts on More the menus no tab covers, such as the Friend Log', async () => {
            mountBar();
            state.ui.notifiedMenus = ['friend-log', 'notification'];
            await wrapper.vm.$nextTick();

            expect(tab('more').find('[data-testid="tab-dot"]').exists()).toBe(true);
            expect(state.ui.getMenuDotColor).toHaveBeenCalledWith(['friend-log']);
            expect(tab('notification').find('[data-testid="tab-dot"]').exists()).toBe(true);
        });

        it('shows no dot when the rules give a menu no colour', async () => {
            state.ui.getMenuDotColor = vi.fn(() => null);
            mountBar();
            state.ui.notifiedMenus = ['notification', 'friend-log'];
            await wrapper.vm.$nextTick();

            expect(wrapper.findAll('[data-testid="tab-dot"]')).toHaveLength(0);
        });

        it('clears when upstream clears the menu on opening its page', async () => {
            state.ui.notifiedMenus = ['notification'];
            mountBar();
            expect(tab('notification').find('[data-testid="tab-dot"]').exists()).toBe(true);
            state.ui.notifiedMenus = [];
            await wrapper.vm.$nextTick();
            expect(tab('notification').find('[data-testid="tab-dot"]').exists()).toBe(false);
        });
    });
});
