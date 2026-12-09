import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';

import HeadlessServerStatus from '../HeadlessServerStatus.vue';
import LocalModeStatus from '../LocalModeStatus.vue';

vi.mock('vue-i18n', () => ({
    useI18n: () => ({ t: (key) => key })
}));
vi.mock('@/components/ui/popover', () => ({
    Popover: { props: ['open'], template: '<div><slot /></div>' },
    PopoverTrigger: { template: '<div><slot /></div>' },
    PopoverContent: { template: '<div><slot /></div>' }
}));
vi.mock('@/components/ui/tooltip', () => ({
    TooltipWrapper: { props: ['content'], template: '<div :title="content"><slot /></div>' }
}));
vi.mock('@/components/HeadlessApiKeysDialog.vue', () => ({ default: { template: '<div />' } }));

let wrapper;
let agent;

const buttonByText = (needle) => wrapper.findAll('button').find((b) => b.text().includes(needle));

beforeEach(() => {
    agent = {
        mode: 'local',
        transferToServer: vi.fn().mockResolvedValue({ ok: true }),
        useExistingServer: vi.fn().mockResolvedValue({ ok: true })
    };
    window.vrcxDesktopAgent = agent;
});

afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    delete window.vrcxDesktopAgent;
});

async function fillForm({ confirm } = {}) {
    await wrapper.find('input[placeholder="status_bar.local_mode_server_url"]').setValue('https://vrcx.example');
    await wrapper.find('input[placeholder="status_bar.local_mode_code"]').setValue('123456');
    if (confirm) {
        await wrapper.find('input[type="checkbox"]').setValue(true);
    }
}

describe('LocalModeStatus.vue', () => {
    it('offers both ways to a server', () => {
        wrapper = mount(LocalModeStatus);
        expect(wrapper.text()).toContain('status_bar.local_mode_transfer');
        expect(wrapper.text()).toContain('status_bar.local_mode_use_server');
    });

    it('will not move the data until the replace-the-server confirmation is ticked', async () => {
        wrapper = mount(LocalModeStatus);
        await buttonByText('status_bar.local_mode_transfer').trigger('click');
        await fillForm();
        expect(buttonByText('status_bar.local_mode_transfer_start').attributes('disabled')).toBeDefined();

        await fillForm({ confirm: true });
        await wrapper.find('form').trigger('submit');
        expect(agent.transferToServer).toHaveBeenCalledWith('https://vrcx.example', '123456');
        expect(agent.useExistingServer).not.toHaveBeenCalled();
    });

    it('connects to an existing server without a confirmation or a transfer', async () => {
        wrapper = mount(LocalModeStatus);
        await buttonByText('status_bar.local_mode_use_server').trigger('click');
        await fillForm();
        await wrapper.find('form').trigger('submit');
        expect(agent.useExistingServer).toHaveBeenCalledWith('https://vrcx.example', '123456');
        expect(agent.transferToServer).not.toHaveBeenCalled();
    });

    it('shows the main process error and stays open', async () => {
        agent.useExistingServer.mockResolvedValue({ ok: false, error: 'Invalid code' });
        wrapper = mount(LocalModeStatus);
        await buttonByText('status_bar.local_mode_use_server').trigger('click');
        await fillForm();
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        expect(wrapper.text()).toContain('Invalid code');
    });
});

describe('HeadlessServerStatus.vue in the desktop local mode', () => {
    it('shows the local-mode entry instead of the server list', () => {
        wrapper = mount(HeadlessServerStatus);
        expect(wrapper.findComponent(LocalModeStatus).exists()).toBe(true);
        expect(wrapper.text()).not.toContain('status_bar.headless_servers');
    });
});
