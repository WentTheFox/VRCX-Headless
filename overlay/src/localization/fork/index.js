/**
 * The fork's English strings, kept out of upstream's `src/localization/en.json`
 * so upstream's edits to that file never conflict with ours (AGENTS.md §2,
 * invariant 7). `./en.json` holds only the keys the fork adds or rewords;
 * `withForkStrings` lays them over upstream's English messages when they load.
 *
 * Other locales get nothing: a fork key they lack falls back to English through
 * vue-i18n's `fallbackLocale`, as it did when the keys lived in `en.json`.
 *
 * This folder sits below `src/localization/` so upstream's `./*.json` glob in
 * `src/localization/index.js` does not take `fork/en.json` for a language.
 */
import forkEn from './en.json';
import { mergeMessages } from './merge.js';

const FORK_MESSAGES = { en: forkEn };

/**
 * @param {string} locale
 * @param {Record<string, any>} messages Upstream's messages for `locale`
 * @returns {Record<string, any>}
 */
export function withForkStrings(locale, messages) {
    const overlay = FORK_MESSAGES[locale];
    return overlay ? mergeMessages(messages, overlay) : messages;
}
