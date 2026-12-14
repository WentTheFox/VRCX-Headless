<template>
    <nav class="vrcx-mobile-tab-bar" :aria-label="t('mobile.tab_bar.label')">
        <button
            v-for="tab in TABS"
            :key="tab.key"
            type="button"
            class="vrcx-mobile-tab"
            :data-tab="tab.key"
            :aria-current="isActive(tab) ? 'page' : undefined"
            @click="emit('select', tab)">
            <span class="vrcx-mobile-tab-icon">
                <component :is="tab.icon" class="size-5" aria-hidden="true" />
                <span
                    v-if="dotColor(tab)"
                    class="vrcx-mobile-tab-dot"
                    data-testid="tab-dot"
                    :style="{ background: dotColor(tab) }" />
            </span>
            <span class="vrcx-mobile-tab-label">{{ t(tab.label) }}</span>
            <span v-if="dotColor(tab)" class="sr-only">{{ t('mobile.tab_bar.unread') }}</span>
        </button>
    </nav>
</template>

<script setup>
    /**
     * Fork, web client only: the phone's bottom tab bar (`MobileLayout.vue`). Four destinations a phone user opens
     * most, and More, which opens upstream's own nav menu as a sheet: every other page, the user's nav layout
     * and sign-out stay where upstream keeps them.
     *
     * A tab shows upstream's own unread dot (the one its nav menu shows, in the colour the user's rules give it):
     * Notification for new notifications, More for the other menus that have something new (the Friend Log).
     * Upstream clears a menu's dot when its page opens.
     */
    import { Bell, Menu, Rss, Search, Users } from 'lucide-vue-next';
    import { useI18n } from 'vue-i18n';
    import { useRoute } from 'vue-router';

    import { useUiStore } from '../../stores';

    const props = defineProps({
        view: { type: String, required: true }
    });
    const emit = defineEmits(['select']);

    const { t } = useI18n();
    const route = useRoute();
    const uiStore = useUiStore();

    const TABS = [
        { key: 'feed', view: 'page', route: 'feed', icon: Rss, label: 'nav_tooltip.feed' },
        { key: 'friends', view: 'friends', icon: Users, label: 'mobile.tab_bar.friends' },
        { key: 'notification', view: 'page', route: 'notification', icon: Bell, label: 'nav_tooltip.notification' },
        { key: 'search', view: 'page', route: 'search', icon: Search, label: 'nav_tooltip.search' },
        { key: 'more', view: 'more', icon: Menu, label: 'mobile.tab_bar.more' }
    ];

    const TAB_ROUTES = new Set(TABS.map((tab) => tab.route).filter(Boolean));

    /** The colour of the tab's unread dot, or null for none. */
    function dotColor(tab) {
        if (tab.key === 'more') {
            const elsewhere = uiStore.notifiedMenus.filter((menu) => !TAB_ROUTES.has(menu));
            return elsewhere.length > 0 ? uiStore.getMenuDotColor(elsewhere) : null;
        }
        if (tab.route && uiStore.notifiedMenus.includes(tab.route)) {
            return uiStore.getMenuDotColor([tab.route]);
        }
        return null;
    }

    function isActive(tab) {
        if (tab.view === 'friends') {
            return props.view === 'friends';
        }
        return props.view === 'page' && tab.route !== undefined && route.name === tab.route;
    }
</script>
