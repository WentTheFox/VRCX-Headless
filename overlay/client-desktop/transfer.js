/**
 * Progress page for the switch from local mode to headless mode
 * (`src-electron/headlessTransfer.js`). The main process replaces the app's
 * window with this page so nothing writes to the database while it is
 * copied, then relaunches in headless mode once the server has it. Hand-rolled
 * DOM like `setup.js`: no `src/**` dependency, no Vite build of its own.
 */
const root = document.getElementById('root');

const BOX_STYLE =
    'display:flex;flex-direction:column;gap:0.75rem;width:26rem;padding:2rem;border-radius:0.5rem;background:#25252b;';
const BUTTON_STYLE = 'padding:0.5rem;border-radius:0.25rem;border:none;background:#4a4af0;color:#fff;cursor:pointer;';

root.style.cssText = 'display:flex;align-items:center;justify-content:center;height:100vh;';
const box = document.createElement('div');
box.style.cssText = BOX_STYLE;
root.append(box);

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) {
        return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    }
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * @param {{ phase: string; sent: number; total: number; error: string | null }} state
 */
function render(state) {
    box.replaceChildren();
    const title = document.createElement('h1');
    title.style.cssText = 'margin:0;font-size:1.25rem;';
    const detail = document.createElement('p');
    detail.style.cssText = 'margin:0;font-size:0.875rem;color:#bbb;';
    box.append(title, detail);

    if (state.phase === 'error') {
        title.textContent = 'The transfer did not finish';
        detail.style.color = '#f87171';
        detail.textContent = state.error ?? 'Unknown error.';
        const note = document.createElement('p');
        note.style.cssText = 'margin:0;font-size:0.8125rem;color:#bbb;';
        note.textContent = 'Nothing on this computer was changed. You can go back to VRCX and try again.';
        const back = document.createElement('button');
        back.type = 'button';
        back.textContent = 'Back to VRCX';
        back.style.cssText = BUTTON_STYLE;
        back.addEventListener('click', () => window.vrcxDesktopAgent.abortTransfer());
        box.append(note, back);
        return;
    }

    title.textContent = 'Moving your data to the server';
    if (state.phase === 'snapshot') {
        detail.textContent = 'Preparing a copy of your database…';
    } else if (state.phase === 'upload') {
        detail.textContent =
            state.total > 0 ? `Uploading ${formatBytes(state.sent)} of ${formatBytes(state.total)}` : 'Uploading…';
        const bar = document.createElement('progress');
        bar.max = state.total || 1;
        bar.value = state.sent;
        bar.style.cssText = 'width:100%;';
        box.append(bar);
    } else {
        detail.textContent = 'Done. The server is restarting to apply it, and VRCX will reopen as its client.';
    }
}

window.vrcxDesktopAgent.onTransferProgress(render);
window.vrcxDesktopAgent.getTransferState().then(render);
