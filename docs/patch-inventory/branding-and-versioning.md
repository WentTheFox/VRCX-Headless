# Patch inventory: Fork branding and version display

> Part of the §5 patch inventory; index and rules: [`../patch-inventory.md`](../patch-inventory.md).

**Covers:** Fork name, GitHub links, "based on VRCX version" display, nav menu header.

**Add an entry here when:** anything shows the fork's identity or version in the UI.

Newest rows go at the bottom. Keep the four columns; the Anchor must let someone re-find the edit after upstream reformats the file.

- `src/components/nav-menu/NavMenu.vue` (+ its test): The footer badge shows `currentVersion` (`appVersion` now reads `VRCX Headless <version>`), and the GitHub link opens `links.github`, the fork's repository, instead of a second hardcoded upstream URL
  - the `storeToRefs(VRCXUpdaterStore)` destructure; the `version` computed; `openGithub()`
- `src/components/nav-menu/NavMenuFooter.vue`: (2026-08-23) The "Manage" nav dropdown's header (logo + app name, `@open-github`) now reads "VRCX Headless" instead of plain "VRCX". Removed the "Help & Support" dropdown's Discord entry (`emit('support-link', 'discord')`) Found live: with `discord` removed from `link.js` (that file's own entry, driven by removing the Settings page's Support row), `NavMenu.vue`'s `handleSupportLink('discord')` silently no-opped (`links[id]` undefined, guarded by `if (target)`) rather than crashing — a dead menu item is still wrong, so it was removed outright to match the Settings-page decision rather than left clickable-but-broken. The plain "VRCX" header text is the same in-app-branding gap as `SystemTab.vue`'s old "(Linux)" version prefix, just a different screen a user found it on
  - the "VRCX Headless" text beside the logo; the removed Discord `DropdownMenuItem`
- `src/shared/constants/link.js`: (2026-08-23) `github` retargeted from `https://github.com/vrcx-team/VRCX` to `https://github.com/WentTheFox/VRCX-Headless`; `discord` key removed entirely (its one caller, `SystemTab.vue`'s "Support" row, was removed in the same pass — see that file's own entry) Fork branding — this fork's Settings page should point at its own repository, not upstream's, and has no support Discord of its own to link
  - the `links` object
- `src/localization/fork/en.json`: Fork branding strings: "Based on VRCX version", "VRCX Headless on GitHub", the Fork Update section and its toasts; the Support and Discord keys are dropped with their UI. Other locales fall back to English
  - `general.general`, `general.fork_update`, `nav_menu.github`, the `message.vrcx_updater.fork_*` keys
