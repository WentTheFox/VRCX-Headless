'use strict';
/**
 * The stored server list (`VRCX_Servers` in `VRCX.json`), shared by the
 * Electron main process (`serverConnection.js`) and the headless desktop
 * agent. Kept free of Electron imports.
 */

/**
 * @param {string} url
 * @returns {string}
 */
function serverLabel(url) {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}

/**
 * Reads `VRCX_Servers`, migrating the old flat
 * `VRCX_ServerUrl`/`VRCX_ServerToken` keys into a single-entry array (marked
 * default) if `VRCX_Servers` doesn't exist yet — the legacy keys are left
 * alone afterward rather than deleted, since removing them buys nothing and
 * a read-only migration should stay exactly that.
 *
 * @param {{ Get(key: string): string; Set(key: string, value: string): void; Save(): void }} storage
 * @returns {{ url: string; token: string; label: string; isDefault: boolean }[]}
 */
function readServers(storage) {
    const raw = storage.Get('VRCX_Servers');
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                return parsed;
            }
        } catch {
            // Corrupt value — fall through to the legacy-key migration
            // below rather than crashing the whole app over a bad string.
        }
    }
    const legacyUrl = storage.Get('VRCX_ServerUrl');
    const legacyToken = storage.Get('VRCX_ServerToken');
    if (legacyUrl && legacyToken) {
        const servers = [
            {
                url: legacyUrl,
                token: legacyToken,
                label: serverLabel(legacyUrl),
                isDefault: true
            }
        ];
        writeServers(storage, servers);
        return servers;
    }
    return [];
}

/**
 * @param {{ Set(key: string, value: string): void; Save(): void }} storage
 * @param {{ url: string; token: string; label: string; isDefault: boolean }[]} servers
 */
function writeServers(storage, servers) {
    storage.Set('VRCX_Servers', JSON.stringify(servers));
    storage.Save();
}

/**
 * @param {{ url: string; token: string; label: string; isDefault: boolean }[]} servers
 */
function getDefaultServer(servers) {
    return servers.find((s) => s.isDefault) ?? servers[0] ?? null;
}

/**
 * Adds or updates a server entry and persists the whole list.
 * `completeSession()` calls this on every login/refresh, so `isDefault`
 * left `undefined` (not `false`) is what "don't touch the existing default
 * flag" means here — an ordinary token refresh must not silently un-default
 * whatever was already the default just because it happened to refresh
 * first. The very first server ever added still becomes default
 * automatically (`servers.length === 0` at insert time).
 *
 * @param {{ url: string; token: string; label: string; isDefault: boolean }[]} servers
 * @param {string} url
 * @param {string} token
 * @param {{ isDefault?: boolean }} [options]
 * @returns {{ url: string; token: string; label: string; isDefault: boolean }[]}
 */
function upsertServer(servers, url, token, { isDefault } = {}) {
    const existing = servers.find((s) => s.url === url);
    if (existing) {
        existing.token = token;
        if (isDefault !== undefined) {
            existing.isDefault = isDefault;
        }
    } else {
        servers.push({
            url,
            token,
            label: serverLabel(url),
            isDefault: isDefault ?? servers.length === 0
        });
    }
    if (isDefault) {
        for (const s of servers) {
            if (s.url !== url) {
                s.isDefault = false;
            }
        }
    }
    return servers;
}

/**
 * @param {{ url: string; token: string; label: string; isDefault: boolean }[]} servers
 * @param {string} url
 * @returns {boolean} Whether a matching server was found
 */
function setDefaultServer(servers, url) {
    let found = false;
    for (const s of servers) {
        s.isDefault = s.url === url;
        found ||= s.isDefault;
    }
    return found;
}

module.exports = {
    serverLabel,
    readServers,
    writeServers,
    getDefaultServer,
    upsertServer,
    setDefaultServer
};
