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
        useExistingServer: vi.fn().mockResolvedValue({ ok: true }),
        oidcConfig: vi.fn().mockResolvedValue({ enabled: false }),
        modeOidcStart: vi.fn(),
        modeOidcPoll: vi.fn()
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

describe('LocalModeStatus.vue with a server that uses an identity provider', () => {
    const device = {
        ok: true,
        deviceCode: 'dev',
        userCode: 'ABCD-1234',
        link: 'https://id.example/device',
        interval: 5,
        expiresIn: 600
    };

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
        agent.oidcConfig.mockResolvedValue({ enabled: true, name: 'Pocket ID' });
        agent.modeOidcStart.mockResolvedValue(device);
        agent.modeOidcPoll.mockResolvedValue({ ok: true, status: 'pending' });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    async function openFor(choiceText, { confirm } = {}) {
        wrapper = mount(LocalModeStatus);
        await buttonByText(choiceText).trigger('click');
        const input = wrapper.find('input[placeholder="status_bar.local_mode_server_url"]');
        await input.setValue('https://vrcx.example');
        await input.trigger('change');
        await flushPromises();
        if (confirm) {
            await wrapper.find('input[type="checkbox"]').setValue(true);
        }
    }

    it('asks for no code and offers the sign-in instead', async () => {
        await openFor('status_bar.local_mode_use_server');
        expect(agent.oidcConfig).toHaveBeenCalledWith('https://vrcx.example');
        expect(wrapper.find('input[placeholder="status_bar.local_mode_code"]').exists()).toBe(false);
        expect(buttonByText('status_bar.local_mode_oidc_start').attributes('disabled')).toBeUndefined();
    });

    it('keeps the code field for a server that still uses one', async () => {
        agent.oidcConfig.mockResolvedValue({ enabled: false });
        await openFor('status_bar.local_mode_use_server');
        expect(wrapper.find('input[placeholder="status_bar.local_mode_code"]').exists()).toBe(true);
    });

    it('shows the code, asks at the server pace, and stops once approved', async () => {
        agent.modeOidcPoll.mockResolvedValueOnce({ ok: true, status: 'pending' }).mockResolvedValue({
            ok: true,
            status: 'ok'
        });
        await openFor('status_bar.local_mode_use_server');
        await wrapper.find('form').trigger('submit');
        await flushPromises();

        expect(agent.modeOidcStart).toHaveBeenCalledWith('https://vrcx.example', 'use-server');
        expect(wrapper.text()).toContain('ABCD-1234');
        expect(wrapper.text()).toContain('https://id.example/device');
        expect(agent.modeOidcPoll).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(5000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(1);
        expect(agent.modeOidcPoll).toHaveBeenCalledWith('https://vrcx.example', 'dev', 'use-server');
        await vi.advanceTimersByTimeAsync(5000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(60000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(2);
        expect(agent.useExistingServer).not.toHaveBeenCalled();
    });

    it('backs off when the server says to slow down', async () => {
        agent.modeOidcPoll.mockResolvedValueOnce({ ok: true, status: 'slow_down' });
        await openFor('status_bar.local_mode_use_server');
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        await vi.advanceTimersByTimeAsync(5000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(9000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(agent.modeOidcPoll).toHaveBeenCalledTimes(2);
    });

    it('will not move the data until the replace-the-server confirmation is ticked', async () => {
        await openFor('status_bar.local_mode_transfer');
        expect(buttonByText('status_bar.local_mode_oidc_start').attributes('disabled')).toBeDefined();

        await wrapper.find('input[type="checkbox"]').setValue(true);
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        expect(agent.modeOidcStart).toHaveBeenCalledWith('https://vrcx.example', 'transfer');
    });

    it('stops asking when cancelled', async () => {
        await openFor('status_bar.local_mode_use_server');
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        await buttonByText('status_bar.headless_cancel').trigger('click');
        await vi.advanceTimersByTimeAsync(60000);
        expect(agent.modeOidcPoll).not.toHaveBeenCalled();
        expect(wrapper.text()).not.toContain('ABCD-1234');
    });

    it('shows why the sign-in could not start', async () => {
        agent.modeOidcStart.mockResolvedValue({ ok: false, error: 'Could not reach the server' });
        await openFor('status_bar.local_mode_use_server');
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        expect(wrapper.text()).toContain('Could not reach the server');
        expect(agent.modeOidcPoll).not.toHaveBeenCalled();
    });

    it('shows a refused approval and goes back to the form', async () => {
        agent.modeOidcPoll.mockResolvedValue({ ok: false, error: 'Sign-in was denied' });
        await openFor('status_bar.local_mode_use_server');
        await wrapper.find('form').trigger('submit');
        await flushPromises();
        await vi.advanceTimersByTimeAsync(5000);
        expect(wrapper.text()).toContain('Sign-in was denied');
        expect(wrapper.text()).not.toContain('ABCD-1234');
    });
});

describe('HeadlessServerStatus.vue in the desktop local mode', () => {
    it('shows the local-mode entry instead of the server list', () => {
        wrapper = mount(HeadlessServerStatus);
        expect(wrapper.findComponent(LocalModeStatus).exists()).toBe(true);
        expect(wrapper.text()).not.toContain('status_bar.headless_servers');
    });
});
