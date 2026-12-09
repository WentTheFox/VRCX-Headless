<template>
    <div class="flex flex-col gap-10 py-2">
        <SettingsGroup :title="t('view.settings.general.general.header')">
            <div class="flex flex-col gap-0.5 px-1 py-1">
                <div class="flex-1">
                    <span class="block truncate font-medium text-sm leading-[18px]">{{
                        t('view.settings.general.general.version')
                    }}</span>
                    <span class="block truncate text-xs text-muted-foreground" v-text="appVersion"></span>
                </div>
            </div>

            <div class="flex flex-col gap-0.5 px-1 py-1">
                <div class="flex-1">
                    <span class="block truncate font-medium text-sm leading-[18px]">{{
                        t('view.settings.general.general.upstream_version')
                    }}</span>
                    <span class="block truncate text-xs text-muted-foreground" v-text="upstreamVersion"></span>
                </div>
            </div>

            <div
                v-if="!noUpdater && !isWeb"
                class="flex flex-col gap-0.5 px-1 py-1 cursor-pointer"
                @click="checkForVRCXUpdate">
                <div class="flex-1">
                    <span class="block truncate font-medium text-sm leading-[18px]">{{
                        t('view.settings.general.general.latest_app_version')
                    }}</span>
                    <span
                        v-if="latestAppVersion"
                        class="block truncate text-xs text-muted-foreground"
                        v-text="latestAppVersion"></span>
                    <span v-else class="block truncate text-xs text-muted-foreground">{{
                        t('view.settings.general.general.latest_app_version_refresh')
                    }}</span>
                </div>
            </div>

            <div class="flex flex-col gap-0.5 px-1 py-1 cursor-pointer" @click="openExternalLink(links.github)">
                <div class="flex-1">
                    <span class="block truncate font-medium text-sm leading-[18px]">{{
                        t('view.settings.general.general.repository_url')
                    }}</span>
                    <span v-once class="block truncate text-xs text-muted-foreground">{{ links.github }}</span>
                </div>
            </div>
        </SettingsGroup>

        <!--
            Fork addition (VRCX-Headless): the server-driven desktop updater
            (src/stores/vrcxUpdaterFork.js's checkForForkUpdate). There is no
            upstream "VRCX Updater" group any more: `.no-updater` makes every
            build permanent and upstream's api0.vrcx.app channel is not this
            fork's, so it only ever said "automatic updates aren't available
            yet" while this flow did exactly that. The changelog button opens
            the same ChangelogDialog as the nav menu, which now renders the
            bundled fork CHANGELOG.md.
        -->
        <SettingsGroup v-if="isLinux" :title="t('view.settings.general.fork_update.header')">
            <div class="flex flex-col gap-0.5 px-1 py-1">
                <div class="flex-1">
                    <span class="block truncate font-medium text-sm leading-[18px]">{{
                        t('view.settings.general.fork_update.status')
                    }}</span>
                    <span v-if="forkUpdateStatus === 'in-sync'" class="block truncate text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.in_sync') }}
                    </span>
                    <span
                        v-else-if="forkUpdateStatus === 'checking'"
                        class="block truncate text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.checking') }}
                    </span>
                    <span
                        v-else-if="forkUpdateStatus === 'installing'"
                        class="block truncate text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.installing', { progress: updateProgressText() }) }}
                    </span>
                    <span v-else-if="forkUpdateStatus === 'unsupported'" class="block text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.unsupported') }}
                    </span>
                    <span
                        v-else-if="forkUpdateStatus === 'mismatch-offline'"
                        class="block truncate text-xs text-destructive">
                        {{
                            t('view.settings.general.fork_update.mismatch', {
                                client: installedForkVersion,
                                server: forkServerVersion || '?'
                            })
                        }}
                    </span>
                    <span v-else class="block truncate text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.idle') }}
                    </span>
                </div>
                <div
                    v-if="forkUpdateStatus !== 'checking' && forkUpdateStatus !== 'installing'"
                    class="flex flex-col gap-1">
                    <span class="block text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.repo') }}
                    </span>
                    <Input
                        v-model="forkRepoInput"
                        class="h-8"
                        :disabled="forkUpdateRepoLocked"
                        placeholder="https://github.com/owner/repo"
                        :aria-label="t('view.settings.general.fork_update.repo')" />
                    <span v-if="forkUpdateRepoLocked" class="block text-xs text-muted-foreground">
                        {{ t('view.settings.general.fork_update.repo_locked') }}
                    </span>
                </div>
                <Button
                    v-if="forkUpdateStatus !== 'checking' && forkUpdateStatus !== 'installing'"
                    size="sm"
                    variant="outline"
                    class="w-fit"
                    :disabled="!canSelfUpdate"
                    @click="checkForForkUpdate({ force: true, repoInput: forkRepoInput })">
                    {{
                        forkUpdateStatus === 'mismatch-offline'
                            ? t('view.settings.general.fork_update.retry')
                            : t('view.settings.general.fork_update.check_now')
                    }}
                </Button>
                <Button
                    v-if="forkUpdateStatus !== 'checking' && forkUpdateStatus !== 'installing'"
                    size="sm"
                    variant="outline"
                    class="w-fit"
                    @click="showChangeLogDialog">
                    {{ t('nav_menu.changelog') }}
                </Button>
            </div>
        </SettingsGroup>

        <SettingsGroup :title="t('view.settings.general.application.header')">
            <SettingsItem v-if="supportsStartup" :label="startupLabel" toggle>
                <Switch
                    :model-value="isStartAtWindowsStartup"
                    :ariaLabel="startupLabel"
                    @update:modelValue="setIsStartAtWindowsStartup" />
            </SettingsItem>

            <SettingsItem v-if="supportsStartup" :label="t('view.settings.general.application.minimized')" toggle>
                <Switch
                    :model-value="isStartAsMinimizedState"
                    :ariaLabel="t('view.settings.general.application.minimized')"
                    @update:modelValue="setIsStartAsMinimizedState" />
            </SettingsItem>

            <SettingsItem v-if="!isMacOS" :label="t('view.settings.general.application.tray')" toggle>
                <Switch
                    :model-value="isCloseToTray"
                    :ariaLabel="t('view.settings.general.application.tray')"
                    @update:modelValue="setIsCloseToTray" />
            </SettingsItem>

            <SettingsItem
                v-if="!isLinux"
                :label="t('view.settings.general.application.disable_gpu_acceleration')"
                :description="t('view.settings.general.application.disable_gpu_acceleration_tooltip')"
                toggle>
                <Switch
                    :model-value="disableGpuAcceleration"
                    :ariaLabel="t('view.settings.general.application.disable_gpu_acceleration')"
                    @update:modelValue="setDisableGpuAcceleration" />
            </SettingsItem>

            <SettingsItem
                v-if="!isLinux"
                :label="t('view.settings.general.application.disable_vr_overlay_gpu_acceleration')"
                :description="t('view.settings.general.application.disable_gpu_acceleration_tooltip')"
                toggle>
                <Switch
                    :model-value="disableVrOverlayGpuAcceleration"
                    @update:modelValue="setDisableVrOverlayGpuAcceleration" />
            </SettingsItem>

            <SettingsItem :label="t('view.settings.general.application.proxy')">
                <Button size="sm" variant="outline" @click="promptProxySettings">{{
                    t('view.settings.general.application.proxy')
                }}</Button>
            </SettingsItem>
        </SettingsGroup>

        <SettingsGroup :title="t('view.settings.general.contributors.header')">
            <div>
                <img
                    src="https://contrib.rocks/image?repo=vrcx-team/VRCX"
                    alt="Contributors"
                    class="cursor-pointer"
                    @click="openExternalLink('https://github.com/vrcx-team/VRCX/graphs/contributors')" />
            </div>
        </SettingsGroup>

        <SettingsGroup :title="t('view.settings.general.legal_notice.header')">
            <div class="flex flex-col gap-2 text-sm text-muted-foreground mb-2">
                <p class="m-0">
                    &copy; 2019-2026
                    <a class="cursor-pointer" @click="openExternalLink('https://github.com/pypy-vrc')">pypy</a> &amp;
                    <a class="cursor-pointer" @click="openExternalLink('https://github.com/Natsumi-sama')">Natsumi</a>
                    &amp;
                    <a class="cursor-pointer" @click="openExternalLink('https://github.com/Map1en')">Map1en</a>
                </p>
                <p class="m-0">{{ t('view.settings.general.legal_notice.info') }}</p>
                <p class="m-0">{{ t('view.settings.general.legal_notice.disclaimer1') }}</p>
                <p class="m-0">{{ t('view.settings.general.legal_notice.disclaimer2') }}</p>
            </div>

            <SettingsItem :label="t('view.settings.general.legal_notice.open_source_software_notice')">
                <Button size="sm" variant="outline" @click="openOSSDialog">{{
                    t('view.settings.general.legal_notice.open_source_software_notice')
                }}</Button>
            </SettingsItem>
        </SettingsGroup>

        <OpenSourceSoftwareNoticeDialog v-if="ossDialog" v-model:ossDialog="ossDialog" />
    </div>
</template>

<script setup>
    import { computed, defineAsyncComponent, ref, watch } from 'vue';
    import { Button } from '@/components/ui/button';
    import { Input } from '@/components/ui/input';
    import { Switch } from '@/components/ui/switch';
    import { storeToRefs } from 'pinia';
    import { useI18n } from 'vue-i18n';

    import { useGeneralSettingsStore, useVRCXUpdaterStore } from '@/stores';
    import { links } from '@/shared/constants';
    import { openExternalLink } from '@/shared/utils';
    import { isHostLinux, isHostMacOS } from '@/shared/utils/hostOs.js';

    import SettingsGroup from '../SettingsGroup.vue';
    import SettingsItem from '../SettingsItem.vue';

    const { t } = useI18n();

    const generalSettingsStore = useGeneralSettingsStore();
    const vrcxUpdaterStore = useVRCXUpdaterStore();

    const {
        isStartAtWindowsStartup,
        isStartAsMinimizedState,
        isCloseToTray,
        disableGpuAcceleration,
        disableVrOverlayGpuAcceleration
    } = storeToRefs(generalSettingsStore);

    const {
        setIsStartAtWindowsStartup,
        setIsStartAsMinimizedState,
        setIsCloseToTray,
        setDisableGpuAcceleration,
        setDisableVrOverlayGpuAcceleration,
        promptProxySettings
    } = generalSettingsStore;

    const {
        appVersion,
        upstreamVersion,
        latestAppVersion,
        noUpdater,
        forkUpdateStatus,
        forkServerVersion,
        forkUpdateRepoUrl,
        forkUpdateRepoLocked,
        installedForkVersion,
        canSelfUpdate
    } = storeToRefs(vrcxUpdaterStore);
    const { checkForVRCXUpdate, showChangeLogDialog, checkForForkUpdate, updateProgressText } = vrcxUpdaterStore;

    // Editable copy of the saved repo; synced when the store loads/learns it.
    const forkRepoInput = ref(forkUpdateRepoUrl.value);
    watch(forkUpdateRepoUrl, (value) => {
        forkRepoInput.value = value;
    });

    const ossDialog = ref(false);
    const isLinux = computed(() => LINUX);
    // Fork addition (VRCX-Headless): a browser tab has no install flow to
    // act on (no `AppApi.DownloadUpdate`/`AppApi.SetStartup` equivalent,
    // `client-web/shims/app-api.js` throws/toasts for both) — prunes the
    // "VRCX Updater" section and "Start with Windows" toggle, same `isWeb`
    // pattern StatusBar.vue already uses for its own web-inapplicable
    // indicators.
    const isWeb = computed(() => WEB);
    const isMacOS = computed(() => {
        return navigator.platform.indexOf('Mac') > -1;
    });
    // SetStartup is implemented for Windows (CEF and Electron) and Linux
    // (XDG autostart); macOS has no implementation and a browser tab can't
    // register anything. "Start minimized" only acts on a `--startup` launch,
    // which only that registration produces, so it shares the gate.
    const supportsStartup = computed(() => !isWeb.value && !isHostMacOS());
    const startupLabel = computed(() =>
        isHostLinux()
            ? t('view.settings.general.application.startup_system')
            : t('view.settings.general.application.startup')
    );

    const OpenSourceSoftwareNoticeDialog = defineAsyncComponent(
        () => import('../../dialogs/OpenSourceSoftwareNoticeDialog.vue')
    );

    function openOSSDialog() {
        ossDialog.value = true;
    }
</script>
