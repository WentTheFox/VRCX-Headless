/** Recording stand-in for `src/shared/utils/appActions.js`: each UI action is recorded, none is performed. */
import { record } from '../recorder.ts';

export function downloadAndSaveJson(fileName: string) {
    record({ kind: 'action', variant: 'downloadAndSaveJson', text: fileName });
}

export function copyToClipboard(text: string) {
    record({ kind: 'action', variant: 'copyToClipboard', text });
}

export function openExternalLink(link: string) {
    record({ kind: 'action', variant: 'openExternalLink', text: link });
}

export function openDiscordProfile(discordId: string) {
    record({ kind: 'action', variant: 'openDiscordProfile', text: discordId });
}

export function openFolderGeneric(path: string) {
    record({ kind: 'action', variant: 'openFolderGeneric', text: path });
}
