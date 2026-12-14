<template>
    <!-- On a desktop the wrapper takes no box (display: contents), so upstream's layout is laid out as before. -->
    <div class="vrcx-mobile-shell" :data-mobile-view="isPhone ? view : undefined">
        <MainLayout />
        <MobileTabBar v-if="isPhone && watchState.isLoggedIn" :view="view" @select="selectTab" />
    </div>
</template>

<script setup>
    /**
     * Fork, web client only: the phone layout around upstream's `MainLayout.vue`, which renders unchanged inside
     * it. `client-web/aliases.ts` points the router's import of `MainLayout.vue` here, and this file's own import
     * of it reaches upstream's (the alias plugin lets a replacement import what it replaces). The Electron build
     * has no such alias, so it never loads this file.
     *
     * At phone width (upstream's own 768 px, where its nav menu turns into an off-canvas sheet) it adds a bottom
     * tab bar, and `mobile.css` shows one panel at a time: the page, or the friends panel full width (the
     * "friends" view). Nothing here saves a setting: the panel sizes and the nav state are shared with the
     * owner's other devices, and a phone must not change their layout.
     *
     * Also at phone width, the back gesture closes the entity dialog a level at a time (`backNavigation.js`).
     */
    import { onUnmounted, ref, watch } from 'vue';
    import { useMediaQuery } from '@vueuse/core';
    import { isNavigationFailure, NavigationFailureType, useRouter } from 'vue-router';

    import { useUiStore } from '../../stores';
    import { watchState } from '../../services/watchState';
    import { installDialogBackNavigation } from './backNavigation';
    import { closeNavSheet, openNavSheet } from './navSheet';
    import { MOBILE_QUERY } from './constants';

    import MainLayout from '../../views/Layout/MainLayout.vue';
    import MobileTabBar from './MobileTabBar.vue';

    import './mobile.css';

    const router = useRouter();
    const isPhone = useMediaQuery(MOBILE_QUERY);

    /** 'page': the routed page fills the screen. 'friends': the friends panel does. */
    const view = ref('page');

    /** @param {{ view: 'page' | 'friends' | 'more'; route?: string }} tab */
    function selectTab(tab) {
        if (tab.view === 'more') {
            openNavSheet();
            return;
        }
        view.value = tab.view;
        if (tab.route && router.currentRoute.value.name !== tab.route) {
            router.push({ name: tab.route });
        }
    }

    /**
     * Calls back after each navigation to another address. The router also runs its hooks when the back gesture
     * pops one of the dialog's history entries, which keeps the address: that is not a navigation here.
     */
    function afterAddressChange(callback) {
        return router.afterEach((to, from, failure) => {
            if (!failure && to.fullPath !== from.fullPath) {
                callback();
            }
        });
    }

    /**
     * Calls back after a navigation to another address, and after one the router refused as a duplicate, which is
     * a tap on the page already showing: it has to show that page too, and close the menu sheet that was used.
     */
    function afterNavigationAttempt(callback) {
        return router.afterEach((to, from, failure) => {
            if (
                failure ? isNavigationFailure(failure, NavigationFailureType.duplicated) : to.fullPath !== from.fullPath
            ) {
                callback();
            }
        });
    }

    // Any navigation (a tab, the menu sheet, a link in a page) shows the page it went to.
    onUnmounted(
        afterNavigationAttempt(() => {
            view.value = 'page';
            closeNavSheet();
        })
    );

    const uiStore = useUiStore();
    let removeBackNavigation = null;
    watch(
        isPhone,
        (phone) => {
            removeBackNavigation?.();
            removeBackNavigation = phone
                ? installDialogBackNavigation({
                      depth: () => uiStore.dialogCrumbs.length,
                      stepBack: () => uiStore.jumpBackDialogCrumb(),
                      watchDepth: (onChange) => watch(() => uiStore.dialogCrumbs.length, onChange),
                      onRouteChange: afterAddressChange
                  })
                : null;
        },
        { immediate: true }
    );
    onUnmounted(() => removeBackNavigation?.());
</script>
