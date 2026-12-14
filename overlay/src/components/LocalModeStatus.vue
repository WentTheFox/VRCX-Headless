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
                    <template v-if="!device">
                        <Input
                            v-model="url"
                            :placeholder="t('status_bar.local_mode_server_url')"
                            class="h-7 text-[11px]"
                            autofocus
                            @change="detectMethod" />
                        <!-- A server with an identity provider has replaced the code (server/README.md). -->
                        <Input
                            v-if="!usesProvider"
                            v-model="code"
                            :placeholder="t('status_bar.local_mode_code')"
                            class="h-7 text-[11px] tracking-[0.2em]"
                            maxlength="6"
                            inputmode="numeric" />
                        <label
                            v-if="choice === 'transfer'"
                            class="flex items-center gap-1.5 text-[11px] text-foreground">
                            <input v-model="confirmed" type="checkbox" />
                            {{ t('status_bar.local_mode_replace_confirm') }}
                        </label>
                    </template>
                    <div v-else class="flex flex-col gap-1">
                        <p class="text-[10px] text-muted-foreground m-0">{{ t('status_bar.local_mode_oidc_wait') }}</p>
                        <p class="text-sm tracking-[0.15em] text-center text-foreground m-0">{{ device.userCode }}</p>
                        <p class="text-[10px] text-muted-foreground m-0 break-all">{{ device.link }}</p>
                    </div>
                    <p v-if="error" class="text-[11px] text-destructive m-0">{{ error }}</p>
                    <div class="flex gap-2">
                        <Button
                            v-if="!device"
                            type="submit"
                            size="sm"
                            class="h-6 px-2 text-[11px]"
                            :disabled="!canSubmit">
                            {{ submitLabel }}
                        </Button>
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            class="h-6 px-2 text-[11px]"
                            :disabled="busy && !device"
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
    import { computed, onBeforeUnmount, ref, watch } from 'vue';
    import { useI18n } from 'vue-i18n';

    import { Button } from '@/components/ui/button';
    import { Input } from '@/components/ui/input';
    import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
    import { TooltipWrapper } from '@/components/ui/tooltip';

    const { t } = useI18n();

    // The desktop's local mode (src-electron/desktopMode.js): where it is
    // switched to headless mode. `transfer` sends this computer's database to
    // the server (server/src/db/import.ts); `use-server` only connects to one
    // that already has its data. Both end in a relaunch.
    const agent = window.vrcxDesktopAgent;

    const open = ref(false);
    const choice = ref(null);
    const url = ref('');
    const code = ref('');
    const confirmed = ref(false);
    const busy = ref(false);
    const error = ref('');
    // What the server signs in with, found from its URL: `null` until known,
    // then { enabled, name? }. A server with an identity provider (its
    // VRCX_OIDC_*) has no 6-digit code, so the form asks for none and signs in
    // through the browser instead (a device login, run by the main process).
    const oidc = ref(null);
    // While waiting for the approval: what to show the user.
    const device = ref(null);
    // Bumped to stop a wait that was cancelled or whose panel closed.
    let run = 0;
    let detectTimer = null;

    const usesProvider = computed(() => oidc.value?.enabled === true);

    const submitLabel = computed(() => {
        if (usesProvider.value) {
            return t('status_bar.local_mode_oidc_start', {
                name: oidc.value.name ?? t('status_bar.local_mode_oidc_default')
            });
        }
        return choice.value === 'transfer'
            ? t('status_bar.local_mode_transfer_start')
            : t('status_bar.local_mode_use_server_start');
    });

    const canSubmit = computed(
        () =>
            !busy.value &&
            url.value.trim() !== '' &&
            (usesProvider.value || /^\d{6}$/.test(code.value.trim())) &&
            (choice.value !== 'transfer' || confirmed.value)
    );

    async function detectMethod() {
        clearTimeout(detectTimer);
        const target = url.value.trim();
        if (target === '') {
            oidc.value = null;
            return;
        }
        let found = { enabled: false };
        try {
            const config = await agent.oidcConfig?.(target);
            if (config?.enabled) {
                found = config;
            }
        } catch {
            // Unreachable, or an older server: the code form is the default.
        }
        if (url.value.trim() === target) {
            oidc.value = found;
        }
    }

    // Look as the URL is typed, not only when the field loses focus.
    watch(url, () => {
        oidc.value = null;
        clearTimeout(detectTimer);
        detectTimer = setTimeout(detectMethod, 500);
    });

    onBeforeUnmount(() => {
        run++;
        clearTimeout(detectTimer);
    });

    function reset() {
        run++;
        clearTimeout(detectTimer);
        device.value = null;
        oidc.value = null;
        choice.value = null;
        url.value = '';
        code.value = '';
        confirmed.value = false;
        error.value = '';
    }

    /**
     * The main process starts the login and opens the browser, then answers
     * each ask at the pace the server names (it is how a device login works);
     * once approved it moves the data or joins the server itself.
     */
    async function signInWithProvider() {
        const target = url.value.trim();
        const action = choice.value;
        const mine = ++run;
        const started = await agent.modeOidcStart(target, action);
        if (!started?.ok) {
            error.value = started?.error ?? t('status_bar.local_mode_failed');
            return;
        }
        device.value = { userCode: started.userCode, link: started.link };
        const deadline = Date.now() + started.expiresIn * 1000;
        let interval = Math.max(1, started.interval) * 1000;
        while (run === mine && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, interval));
            if (run !== mine) {
                return;
            }
            const result = await agent.modeOidcPoll(target, started.deviceCode, action);
            if (run !== mine) {
                return;
            }
            if (!result?.ok) {
                device.value = null;
                error.value = result?.error ?? t('status_bar.local_mode_failed');
                return;
            }
            if (result.status === 'ok') {
                return; // the main process replaces this window or relaunches
            }
            if (result.status === 'slow_down') {
                interval += 5000;
            }
        }
        if (run === mine) {
            device.value = null;
            error.value = t('status_bar.local_mode_oidc_expired');
        }
    }

    async function submit() {
        if (!canSubmit.value) {
            return;
        }
        busy.value = true;
        error.value = '';
        try {
            if (usesProvider.value) {
                await signInWithProvider();
                return;
            }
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
