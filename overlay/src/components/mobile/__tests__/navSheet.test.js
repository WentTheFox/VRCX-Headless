import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeNavSheet, isNavSheetOpen, openNavSheet } from '../navSheet';

function renderSheet(state) {
    document.body.innerHTML = `<div data-slot="sidebar" data-mobile="true" data-state="${state}"></div>`;
}

function recordShortcuts() {
    const presses = [];
    const listener = (event) => presses.push(`${event.ctrlKey ? 'Ctrl+' : ''}${event.key}`);
    window.addEventListener('keydown', listener);
    return { presses, stop: () => window.removeEventListener('keydown', listener) };
}

describe('the phone menu sheet', () => {
    afterEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('opens a closed sheet with upstream shortcut, and leaves an open one alone', () => {
        const recorder = recordShortcuts();
        openNavSheet();
        expect(recorder.presses).toEqual(['Ctrl+b']);

        renderSheet('open');
        expect(isNavSheetOpen()).toBe(true);
        openNavSheet();
        expect(recorder.presses).toEqual(['Ctrl+b']);
        recorder.stop();
    });

    it('closes an open sheet, and does nothing when it is closed or closing', () => {
        const recorder = recordShortcuts();
        renderSheet('closed');
        closeNavSheet();
        expect(recorder.presses).toEqual([]);

        renderSheet('open');
        closeNavSheet();
        expect(recorder.presses).toEqual(['Ctrl+b']);
        recorder.stop();
    });
});
