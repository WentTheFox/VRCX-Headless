import { nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

import MobileLayout from '../MobileLayout.vue';

const mocks = vi.hoisted(() => ({
    phone: null,
    loggedIn: true,
    afterEachHook: null,
    removeAfterEach: vi.fn(),
    push: vi.fn(),
    routeName: 'feed',
    openNavSheet: vi.fn(),
    closeNavSheet: vi.fn(),
    install: vi.fn(),
    uninstall: vi.fn(),
    ui: { dialogCrumbs: [], jumpBackDialogCrumb: vi.fn() },
    DUPLICATED: Symbol('duplicated'),
    OTHER: Symbol('other')
}));

vi.mock('@vueuse/core', () => ({ useMediaQuery: () => mocks.phone }));
vi.mock('vue-router', () => ({
    useRouter: () => ({
        push: mocks.push,
        currentRoute: {
            get value() {
                return { name: mocks.routeName };
            }
        },
        afterEach: (hook) => {
            mocks.afterEachHook = hook;
            return mocks.removeAfterEach;
        }
    }),
    isNavigationFailure: (failure, type) => failure === type,
    NavigationFailureType: { duplicated: mocks.DUPLICATED }
}));
vi.mock('../../../stores', () => ({ useUiStore: () => mocks.ui }));
vi.mock('../../../services/watchState', () => ({
    watchState: {
        get isLoggedIn() {
            return mocks.loggedIn;
        }
    }
}));
vi.mock('../navSheet', () => ({ openNavSheet: mocks.openNavSheet, closeNavSheet: mocks.closeNavSheet }));
vi.mock('../backNavigation', () => ({ installDialogBackNavigation: mocks.install }));
vi.mock('../mobile.css', () => ({}));
vi.mock('../../../views/Layout/MainLayout.vue', () => ({
    default: { template: '<div data-testid="main-layout" />' }
}));
vi.mock('../MobileTabBar.vue', () => ({
    default: {
        props: ['view'],
        emits: ['select'],
        template: '<nav data-testid="tab-bar" :data-view="view" />'
    }
}));

let wrapper;

function mountLayout() {
    wrapper = mount(MobileLayout);
    return wrapper;
}

const selectTab = (tab) => wrapper.getComponent('[data-testid="tab-bar"]').vm.$emit('select', tab);
const navigate = (to, from, failure) => mocks.afterEachHook({ fullPath: to }, { fullPath: from }, failure);

beforeEach(() => {
    mocks.phone = ref(true);
    mocks.loggedIn = true;
    mocks.routeName = 'feed';
    mocks.install.mockReset().mockReturnValue(mocks.uninstall);
    for (const fn of [mocks.push, mocks.openNavSheet, mocks.closeNavSheet, mocks.uninstall, mocks.removeAfterEach]) {
        fn.mockReset();
    }
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
});

describe('MobileLayout', () => {
    it('renders upstream layout alone on a desktop, with no tab bar and no view marker', () => {
        mocks.phone.value = false;
        mountLayout();
        expect(wrapper.find('[data-testid="main-layout"]').exists()).toBe(true);
        expect(wrapper.find('[data-testid="tab-bar"]').exists()).toBe(false);
        expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBeUndefined();
        expect(mocks.install).not.toHaveBeenCalled();
    });

    it('adds the tab bar on a phone once signed in, not before', () => {
        mocks.loggedIn = false;
        mountLayout();
        expect(wrapper.find('[data-testid="tab-bar"]').exists()).toBe(false);
        wrapper.unmount();

        mocks.loggedIn = true;
        mountLayout();
        expect(wrapper.find('[data-testid="tab-bar"]').exists()).toBe(true);
        expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('page');
    });

    it('shows the friends panel for the Friends tab without navigating', async () => {
        mountLayout();
        selectTab({ key: 'friends', view: 'friends' });
        await nextTick();
        expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('friends');
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it('goes to the routed page of a tab, unless it is already showing', async () => {
        mountLayout();
        selectTab({ key: 'search', view: 'page', route: 'search' });
        expect(mocks.push).toHaveBeenCalledWith({ name: 'search' });

        mocks.push.mockClear();
        mocks.routeName = 'search';
        selectTab({ key: 'search', view: 'page', route: 'search' });
        expect(mocks.push).not.toHaveBeenCalled();
    });

    it("opens upstream's menu sheet for More, and changes neither the view nor the route", async () => {
        mountLayout();
        selectTab({ key: 'more', view: 'more' });
        await nextTick();
        expect(mocks.openNavSheet).toHaveBeenCalledTimes(1);
        expect(mocks.push).not.toHaveBeenCalled();
        expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('page');
    });

    describe('after a navigation', () => {
        it('shows the page and closes the menu sheet when the address changed', async () => {
            mountLayout();
            selectTab({ key: 'friends', view: 'friends' });
            await nextTick();

            navigate('/search', '/feed');
            await nextTick();
            expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('page');
            expect(mocks.closeNavSheet).toHaveBeenCalledTimes(1);
        });

        it('does the same for a tap on the page already showing, which the router refuses as a duplicate', async () => {
            mountLayout();
            selectTab({ key: 'friends', view: 'friends' });
            await nextTick();

            navigate('/feed', '/feed', mocks.DUPLICATED);
            await nextTick();
            expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('page');
            expect(mocks.closeNavSheet).toHaveBeenCalledTimes(1);
        });

        it('leaves the view alone for the dialog history entries, which keep the address, and for other failures', async () => {
            mountLayout();
            selectTab({ key: 'friends', view: 'friends' });
            await nextTick();

            navigate('/feed', '/feed');
            navigate('/search', '/feed', mocks.OTHER);
            await nextTick();
            expect(wrapper.get('.vrcx-mobile-shell').attributes('data-mobile-view')).toBe('friends');
            expect(mocks.closeNavSheet).not.toHaveBeenCalled();
        });
    });

    describe('the back gesture', () => {
        it('closes dialogs a level at a time on a phone, wired to the ui store', () => {
            mocks.ui.dialogCrumbs = ['usr_a'];
            mountLayout();
            expect(mocks.install).toHaveBeenCalledTimes(1);
            const options = mocks.install.mock.calls[0][0];
            expect(options.depth()).toBe(1);
            options.stepBack();
            expect(mocks.ui.jumpBackDialogCrumb).toHaveBeenCalledTimes(1);
        });

        it('is removed when the screen grows past a phone, and with the layout', async () => {
            mountLayout();
            mocks.phone.value = false;
            await nextTick();
            expect(mocks.uninstall).toHaveBeenCalledTimes(1);

            wrapper.unmount();
            wrapper = null;
            expect(mocks.removeAfterEach).toHaveBeenCalled();
        });
    });
});
