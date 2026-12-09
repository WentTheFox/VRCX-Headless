<!-- Fork-owned (VRCX-Headless): the Notification Center's "Toasts" tab. See src/composables/useToastHistory.js. -->
<template>
    <div class="flex h-full flex-col overflow-hidden">
        <div class="flex-1 overflow-y-auto px-2 py-2">
            <Item
                v-for="entry in entries"
                :key="entry.id"
                size="sm"
                variant="muted"
                class="mb-1.5"
                data-testid="toast-history-entry">
                <ItemMedia>
                    <component :is="iconFor(entry.type)" class="size-4" :class="colorFor(entry.type)" />
                </ItemMedia>
                <ItemContent class="min-w-0">
                    <ItemTitle
                        v-if="entry.title"
                        class="min-w-0 w-full whitespace-pre-line wrap-break-word select-text">
                        {{ entry.title }}
                    </ItemTitle>
                    <ItemDescription
                        v-if="entry.description"
                        class="text-xs whitespace-pre-line wrap-break-word select-text line-clamp-none">
                        {{ entry.description }}
                    </ItemDescription>
                </ItemContent>
                <div class="flex h-full shrink-0 flex-col items-end">
                    <TooltipWrapper side="top" :content="absoluteTime(entry.createdAt)">
                        <span class="text-[10px] text-muted-foreground whitespace-nowrap">
                            {{ relativeTime(entry.createdAt) }}
                        </span>
                    </TooltipWrapper>
                </div>
            </Item>

            <div v-if="!entries.length" class="flex items-center justify-center p-8 text-sm text-muted-foreground">
                {{ t('side_panel.notification_center.no_toasts') }}
            </div>
        </div>
        <div v-if="entries.length" class="flex justify-center py-3">
            <Button variant="secondary" size="sm" class="text-xs" @click="clear">
                {{ t('side_panel.notification_center.clear_toasts') }}
            </Button>
        </div>
    </div>
</template>

<script setup>
    import { CircleCheck, Info, Loader2, MessageSquare, OctagonX, TriangleAlert } from 'lucide-vue-next';
    import { Item, ItemContent, ItemDescription, ItemMedia, ItemTitle } from '@/components/ui/item';
    import { Button } from '@/components/ui/button';
    import { TooltipWrapper } from '@/components/ui/tooltip';
    import { useI18n } from 'vue-i18n';

    import dayjs from 'dayjs';

    import { useToastHistory } from '../../../composables/useToastHistory';

    const { t } = useI18n();
    const { entries, clear } = useToastHistory();

    const icons = {
        success: CircleCheck,
        info: Info,
        warning: TriangleAlert,
        error: OctagonX,
        loading: Loader2
    };

    const colors = {
        success: 'text-green-500',
        info: 'text-blue-500',
        warning: 'text-yellow-500',
        error: 'text-red-500'
    };

    function iconFor(type) {
        return icons[type] ?? MessageSquare;
    }

    function colorFor(type) {
        return colors[type] ?? 'text-muted-foreground';
    }

    function relativeTime(ts) {
        return dayjs(ts).fromNow(true);
    }

    function absoluteTime(ts) {
        return dayjs(ts).format('YYYY-MM-DD HH:mm:ss');
    }
</script>
