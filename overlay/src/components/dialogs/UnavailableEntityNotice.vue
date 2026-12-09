<template>
    <Alert v-if="entity?.$unavailable" variant="warning" class="mt-2.5" data-testid="unavailable-entity-notice">
        <TriangleAlert />
        <AlertTitle>{{ t('dialog.unavailable_entity.title') }}</AlertTitle>
        <AlertDescription>
            <p>{{ t(`dialog.unavailable_entity.${kind}`) }}</p>
            <p>{{ sourceText }}</p>
        </AlertDescription>
    </Alert>
</template>

<script setup>
    // Fork-owned (VRCX-Headless). Shown at the top of the group, world and
    // avatar dialogs when VRChat says the entity is deleted or private and the
    // dialog shows the server's stored copy instead (src/api/entityCache.ts's
    // unavailableEntityJson). A copy rebuilt from history (game log, friends'
    // locations, notifications) often has little more than a name and a few
    // ids, which is why the rest of the dialog is mostly empty; the notice says
    // so, and says the details may be missing for one that a live fetch already
    // filled in.
    import { computed } from 'vue';
    import { useI18n } from 'vue-i18n';
    import { TriangleAlert } from 'lucide-vue-next';

    import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
    import { timeAgo } from '../../shared/utils';

    const props = defineProps({
        /** The dialog's ref: `groupDialog.ref`, `worldDialog.ref` or `avatarDialog.ref`. */
        entity: { type: Object, default: null },
        kind: {
            type: String,
            required: true,
            validator: (value) => ['group', 'world', 'avatar'].includes(value)
        }
    });

    const { t } = useI18n();

    const sourceText = computed(() => {
        const source = props.entity?.$rebuiltFromHistory ? 'rebuilt' : 'stored';
        const fetchedAt = props.entity?.$lastFetch;
        if (!fetchedAt) {
            return t(`dialog.unavailable_entity.${source}_no_time`);
        }
        return t(`dialog.unavailable_entity.${source}`, { time: timeAgo(fetchedAt) });
    });
</script>
