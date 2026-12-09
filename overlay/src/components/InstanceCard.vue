<template>
    <div class="rounded-xl bg-(--profile-card) p-3">
        <div class="flex items-center justify-between mb-2 pb-1 border-b border-muted-foreground/20">
            <span class="flex items-center gap-2 text-[10px] font-bold uppercase tracking-wide" :style="labelStyle">
                {{ t('dialog.user.info.current_instance') }}
                <slot name="title-badge" />
            </span>
            <span v-if="isRealInstance(location.tag)" class="flex items-center gap-2">
                <InstanceInfo
                    class="flex-row-reverse text-sm"
                    :location="location.tag"
                    :instance="instance"
                    :friendcount="friendCount"
                    :players="players" />
                <InstanceActionBar
                    :buttonStyle="buttonStyle"
                    :location="location.tag"
                    :shortname="location.shortName"
                    :instance="instance"
                    :refresh-tooltip="t('dialog.user.info.refresh_instance_info')"
                    :on-refresh="onRefresh" />
            </span>
        </div>
        <div v-if="location.isOffline">
            <span class="text-sm text-muted-foreground">{{ t('location.offline') }}</span>
        </div>
        <div v-if="location.isPrivate">
            <span class="text-sm text-muted-foreground">{{ t('location.private') }}</span>
        </div>
        <div class="flex flex-col">
            <div v-if="isRealInstance(location.tag)" class="flex items-start gap-1.5 justify-between">
                <div class="flex min-w-0 flex-1 flex-col justify-between gap-1.5">
                    <span
                        class="text-md text-foreground cursor-pointer block truncate"
                        @click="showWorldDialog(location.tag)"
                        :title="worldName"
                        >{{ worldName }}</span
                    >
                    <div class="flex min-w-0 items-center gap-2">
                        <InstanceCategory :location="location.tag" :instance="instance" />
                        <InstanceName
                            class="text-sm"
                            :location-object="location"
                            :display-name="instance?.displayName"
                            :current-user-id="currentUserId" />
                        <InstanceCreator v-if="location.userId" :user-id="location.userId" :user="location.user" />
                        <InstanceGroup v-else-if="location.groupId" :group-id="location.groupId" />
                    </div>
                </div>
                <img
                    v-if="!loading"
                    :src="instance?.world?.thumbnailImageUrl"
                    class="cursor-pointer"
                    style="width: 80px; height: 60px; border-radius: var(--radius-xl)"
                    @click="showFullscreenImageDialog(instance?.world?.imageUrl)"
                    loading="lazy" />
            </div>
            <InstanceUserList
                :class="['mt-1.5 overflow-auto', userListClass]"
                :users="users"
                :creator-id="location.userId"
                :observe="observeUsers"
                @visible="(userId) => emit('user-visible', userId)" />
        </div>
    </div>
</template>

<script setup>
    // The "current instance" card shown on a user's profile (UserDialogInfoTab)
    // and on the Current Instance page. The layout lives here, once, so the two
    // can't drift apart: upstream used to keep this markup inline in
    // UserDialogInfoTab.vue, and a hand-copied version of it elsewhere silently
    // fell behind when upstream restyled the card. When upstream next changes
    // the card, port that change into this file (docs/patch-inventory.md).
    import { computed } from 'vue';
    import { useI18n } from 'vue-i18n';

    import { isRealInstance } from '../shared/utils';
    import { showWorldDialog } from '../coordinators/worldCoordinator';
    import { useGalleryStore } from '../stores';

    import InstanceActionBar from './InstanceActionBar.vue';
    import InstanceCategory from './InstanceCategory.vue';
    import InstanceCreator from './InstanceCreator.vue';
    import InstanceGroup from './InstanceGroup.vue';
    import InstanceInfo from './InstanceInfo.vue';
    import InstanceName from './InstanceName.vue';
    import InstanceUserList from './InstanceUserList.vue';

    const props = defineProps({
        /** The parsed location (`parseLocation(...)`, with `.user` once the creator is known). */
        location: { type: Object, required: true },
        /** The instance record (capacity, platforms, world, ...); `{}` until loaded. */
        instance: { type: Object, default: () => ({}) },
        friendCount: { type: Number, default: undefined },
        loading: { type: Boolean, default: false },
        users: { type: Array, default: () => [] },
        currentUserId: { type: String, default: '' },
        /** Profile theme colours; unset on the Current Instance page. */
        subtextColor: { type: String, default: '' },
        iconColor: { type: String, default: '' },
        onRefresh: { type: Function, default: null },
        /** Fork: who is in the instance, for the pill's count and tooltip (see `InstanceInfo`). */
        players: { type: Array, default: null },
        /** Fork: extra classes for the user list (the page lets it grow, the dialog caps it). */
        userListClass: { type: String, default: 'max-h-37.5' },
        /** Fork: shown until the instance (and so its world) has loaded, or if it never can. */
        fallbackWorldName: { type: String, default: '' },
        /** Fork: report each user's tile becoming visible, so profiles can load lazily. */
        observeUsers: { type: Boolean, default: false }
    });
    const emit = defineEmits(['user-visible']);

    const { t } = useI18n();
    const { showFullscreenImageDialog } = useGalleryStore();

    const worldName = computed(() => props.instance?.world?.name || props.fallbackWorldName || props.location.worldId);
    const labelStyle = computed(() => (props.subtextColor ? { color: props.subtextColor } : undefined));
    const buttonStyle = computed(() => (props.iconColor ? { color: props.iconColor } : undefined));
</script>
