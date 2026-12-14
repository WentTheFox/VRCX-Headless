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
            <component :is="tab.icon" class="size-5" aria-hidden="true" />
            <span>{{ t(tab.label) }}</span>
        </button>
    </nav>
</template>

<script setup>
    /**
     * Fork, web client only: the phone's bottom tab bar (`MobileLayout.vue`). Four destinations a phone user opens
     * most, and More, which opens upstream's own nav menu as a sheet: every other page, the user's nav layout
     * and sign-out stay where upstream keeps them.
     */
    import { Bell, Menu, Rss, Search, Users } from 'lucide-vue-next';
    import { useI18n } from 'vue-i18n';
    import { useRoute } from 'vue-router';

    const props = defineProps({
        view: { type: String, required: true }
    });
    const emit = defineEmits(['select']);

    const { t } = useI18n();
    const route = useRoute();

    const TABS = [
        { key: 'feed', view: 'page', route: 'feed', icon: Rss, label: 'nav_tooltip.feed' },
        { key: 'friends', view: 'friends', icon: Users, label: 'mobile.tab_bar.friends' },
        { key: 'notification', view: 'page', route: 'notification', icon: Bell, label: 'nav_tooltip.notification' },
        { key: 'search', view: 'page', route: 'search', icon: Search, label: 'nav_tooltip.search' },
        { key: 'more', view: 'more', icon: Menu, label: 'mobile.tab_bar.more' }
    ];

    function isActive(tab) {
        if (tab.view === 'friends') {
            return props.view === 'friends';
        }
        return props.view === 'page' && tab.route !== undefined && route.name === tab.route;
    }
</script>
