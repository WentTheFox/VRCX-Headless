/**
 * Recording stand-in for `src/stores/modal.js`: a Pinia store with the real
 * one's id and actions. Every dialog is recorded and declined, since no one
 * is there to answer it.
 */
import { defineStore } from 'pinia';

import { record } from '../recorder.ts';

type DialogOptions = { title?: string; description?: string };

export const useModalStore = defineStore('Modal', () => {
    function confirm(options: DialogOptions = {}) {
        record({ kind: 'confirm', title: options.title, text: options.description });
        return Promise.resolve({ ok: false, checked: false });
    }
    function alert(options: DialogOptions = {}) {
        record({ kind: 'alert', title: options.title, text: options.description });
        return Promise.resolve({ ok: true });
    }
    function prompt(options: DialogOptions = {}) {
        record({ kind: 'prompt', title: options.title, text: options.description });
        return Promise.resolve({ ok: false, value: '' });
    }
    function otpPrompt(options: DialogOptions & { mode?: string } = {}) {
        record({ kind: 'otpPrompt', variant: options.mode, title: options.title, text: options.description });
        return Promise.resolve({ ok: false, reason: 'cancel', value: '' });
    }
    return { confirm, alert, prompt, otpPrompt };
});
