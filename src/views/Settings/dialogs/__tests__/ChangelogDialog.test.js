import { beforeEach, describe, expect, test, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';

// ─── Mocks ───────────────────────────────────────────────────────────

const changeLogDialog = ref({
    visible: true,
    buildName: 'VRCX 2025.1.0',
    changeLog: '## New Features\n- Feature A\n- Feature B'
});

const forkUpdateRepoUrl = ref('https://github.com/WentTheFox/VRCX-Headless');

const openExternalLinkFn = vi.fn();

// Fork: the dialog merges the fork's and upstream's changelogs and announces
// unseen releases, recorded per account in configRepository.
const config = new Map();
vi.mock('../../../../services/config', () => ({
    default: {
        getString: vi.fn(async (key, fallback) => (config.has(key) ? config.get(key) : fallback)),
        setString: vi.fn(async (key, value) => {
            config.set(key, value);
        })
    }
}));
vi.mock('../../../../../CHANGELOG.md?raw', () => ({
    default: `# Changelog

## v20261114.17.0 (2026-12-09)

- Fork change B

## v20261114.16.0 (2026-12-08)

- Fork change A
`
}));
vi.mock('../../../../../UPSTREAM_CHANGELOG.md?raw', () => ({
    default: `# VRCX upstream changelog

## v2026.11.14 (2026-11-15)

### Additions
- Upstream change Y [link](https://x)

## v2026.09.16 (2026-09-16)

- Upstream change X
`
}));

vi.mock('pinia', () => ({
    storeToRefs: () => ({ changeLogDialog, forkUpdateRepoUrl }),
    defineStore: (id, fn) => fn
}));

vi.mock('vue-i18n', () => ({
    useI18n: () => ({
        t: (key) => key,
        locale: require('vue').ref('en')
    })
}));

vi.mock('../../../../stores', () => ({
    useVRCXUpdaterStore: () => ({})
}));

vi.mock('../../../../shared/utils', () => ({
    openExternalLink: (...args) => openExternalLinkFn(...args),
    changeLogRemoveLinks: (text) => text.replace(/([^!])\[[^\]]+\]\([^)]+\)/g, '$1')
}));

// Stub VueShowdown since it's async and we don't need real markdown rendering
vi.mock('vue-showdown', () => ({
    VueShowdown: {
        props: ['markdown', 'flavor', 'options'],
        template: '<div class="changelog-markdown" data-testid="showdown">{{ markdown }}</div>'
    }
}));

import ChangelogDialog from '../ChangelogDialog.vue';

// ─── Helpers ─────────────────────────────────────────────────────────

function mountComponent() {
    return mount(ChangelogDialog, {
        global: {
            stubs: {
                Dialog: {
                    props: ['open'],
                    emits: ['update:open'],
                    template: '<div data-testid="dialog" v-if="open"><slot /></div>'
                },
                DialogContent: { template: '<div><slot /></div>' },
                DialogHeader: { template: '<div><slot /></div>' },
                DialogTitle: { template: '<h2><slot /></h2>' },
                DialogFooter: {
                    template: '<div data-testid="footer"><slot /></div>'
                },
                Button: {
                    emits: ['click'],
                    props: ['variant'],
                    template: '<button @click="$emit(\'click\')"><slot /></button>'
                }
            }
        }
    });
}

// ─── Tests ───────────────────────────────────────────────────────────

describe('ChangelogDialog.vue', () => {
    beforeEach(() => {
        changeLogDialog.value = {
            visible: true,
            buildName: 'VRCX 2025.1.0',
            changeLog: '## New Features\n- Feature A\n- Feature B'
        };
        vi.clearAllMocks();
        config.clear();
        config.set('VRCX_Headless_changelogSeenFork', '20261114.17.0');
        config.set('VRCX_Headless_changelogSeenUpstream', '2026.11.14');
    });

    describe('rendering', () => {
        test('renders dialog title', () => {
            const wrapper = mountComponent();
            expect(wrapper.text()).toContain('dialog.change_log.header');
        });

        test('renders GitHub button', () => {
            const wrapper = mountComponent();
            expect(wrapper.text()).toContain('dialog.change_log.github');
        });

        test('renders Close button', () => {
            const wrapper = mountComponent();
            expect(wrapper.text()).toContain('dialog.change_log.close');
        });

        test('does not render when visible is false', () => {
            changeLogDialog.value.visible = false;
            const wrapper = mountComponent();
            expect(wrapper.find('[data-testid="dialog"]').exists()).toBe(false);
        });
    });

    describe('interactions', () => {
        test('clicking Close button sets visible to false', async () => {
            const wrapper = mountComponent();
            const buttons = wrapper.findAll('button');
            const closeBtn = buttons.find((b) => b.text().includes('dialog.change_log.close'));
            expect(closeBtn).toBeTruthy();

            await closeBtn.trigger('click');
            expect(changeLogDialog.value.visible).toBe(false);
        });

        test('clicking GitHub button opens external link', async () => {
            const wrapper = mountComponent();
            const buttons = wrapper.findAll('button');
            const githubBtn = buttons.find((b) => b.text().includes('dialog.change_log.github'));
            expect(githubBtn).toBeTruthy();

            await githubBtn.trigger('click');
            expect(openExternalLinkFn).toHaveBeenCalledWith('https://github.com/WentTheFox/VRCX-Headless/releases');
        });
    });
});
