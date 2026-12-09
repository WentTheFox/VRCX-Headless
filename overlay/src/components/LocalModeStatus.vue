<template>
    <Popover v-model:open="open">
        <PopoverTrigger as-child>
            <TooltipWrapper :content="t('status_bar.local_mode_title')" side="top">
                <div
                    class="flex items-center gap-1 px-2 h-[22px] whitespace-nowrap border-r border-border cursor-pointer hover:bg-accent">
                    <span class="inline-block size-2 rounded-full shrink-0 bg-muted-foreground" />
                    <span class="text-foreground text-[11px]">{{ t('status_bar.local_mode') }}</span>
                </div>
            </TooltipWrapper>
        </PopoverTrigger>
        <PopoverContent class="w-[320px] px-4 py-3" side="top" align="start">
            <div class="flex flex-col gap-3">
                <span class="font-semibold text-xs text-foreground">{{ t('status_bar.local_mode_title') }}</span>
                <p class="text-[11px] text-muted-foreground m-0">{{ t('status_bar.local_mode_hint') }}</p>

                <div v-if="!choice" class="flex flex-col gap-1.5">
                    <Button size="sm" class="h-7 px-2 text-[11px]" @click="choice = 'transfer'">
                        {{ t('status_bar.local_mode_transfer') }}
                    </Button>
                    <Button variant="ghost" size="sm" class="h-7 px-2 text-[11px]" @click="choice = 'use-server'">
                        {{ t('status_bar.local_mode_use_server') }}
                    </Button>
                </div>

                <form v-else class="flex flex-col gap-1.5 border-t border-border pt-2" @submit.prevent="submit">
                    <p class="text-[10px] text-muted-foreground m-0">
                        {{
                            choice === 'transfer'
                                ? t('status_bar.local_mode_transfer_hint')
                                : t('status_bar.local_mode_use_server_hint')
                        }}
                    </p>
                    <Input
                        v-model="url"
                        :placeholder="t('status_bar.local_mode_server_url')"
                        class="h-7 text-[11px]"
                        autofocus />
                    <Input
                        v-model="code"
                        :placeholder="t('status_bar.local_mode_code')"
                        class="h-7 text-[11px] tracking-[0.2em]"
                        maxlength="6"
                        inputmode="numeric" />
                    <label v-if="choice === 'transfer'" class="flex items-center gap-1.5 text-[11px] text-foreground">
                        <input v-model="confirmed" type="checkbox" />
                        {{ t('status_bar.local_mode_replace_confirm') }}
                    </label>
                    <p v-if="error" class="text-[11px] text-destructive m-0">{{ error }}</p>
                    <div class="flex gap-2">
                        <Button type="submit" size="sm" class="h-6 px-2 text-[11px]" :disabled="!canSubmit">
                            {{
                                choice === 'transfer'
                                    ? t('status_bar.local_mode_transfer_start')
                                    : t('status_bar.local_mode_use_server_start')
                            }}
                        </Button>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            class="h-6 px-2 text-[11px]"
                            :disabled="busy"
                            @click="reset">
                            {{ t('status_bar.headless_cancel') }}
                        </Button>
                    </div>
                </form>
            </div>
        </PopoverContent>
    </Popover>
</template>

<script setup>
    import { computed, ref } from 'vue';
    import { useI18n } from 'vue-i18n';

    import { Button } from '@/components/ui/button';
    import { Input } from '@/components/ui/input';
    import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
    import { TooltipWrapper } from '@/components/ui/tooltip';

    const { t } = useI18n();

    // The desktop's local mode (src-electron/desktopMode.js): where it is
    // switched to headless mode. `transfer` sends this computer's database to
    // the server (server/src/db-import.js); `use-server` only connects to one
    // that already has its data. Both end in a relaunch.
    const agent = window.vrcxDesktopAgent;

    const open = ref(false);
    const choice = ref(null);
    const url = ref('');
    const code = ref('');
    const confirmed = ref(false);
    const busy = ref(false);
    const error = ref('');

    const canSubmit = computed(
        () =>
            !busy.value &&
            url.value.trim() !== '' &&
            /^\d{6}$/.test(code.value.trim()) &&
            (choice.value !== 'transfer' || confirmed.value)
    );

    function reset() {
        choice.value = null;
        url.value = '';
        code.value = '';
        confirmed.value = false;
        error.value = '';
    }

    async function submit() {
        if (!canSubmit.value) {
            return;
        }
        busy.value = true;
        error.value = '';
        try {
            const call = choice.value === 'transfer' ? agent.transferToServer : agent.useExistingServer;
            const result = await call(url.value.trim(), code.value.trim());
            // On success the main process replaces this window or relaunches the app.
            if (!result?.ok) {
                error.value = result?.error ?? t('status_bar.local_mode_failed');
            }
        } catch (err) {
            error.value = err?.message ?? t('status_bar.local_mode_failed');
        } finally {
            busy.value = false;
        }
    }
</script>
