// Fails when a built *web* client bundle still contains the native SQLite binding.
//
// The web client must never open SQLite itself: `src/services/sqlite.js`
// (the only `window.SQLite` caller) is reachable only through the aliased
// `config.js`/`database` modules (client-web/aliases.ts). If an alias silently
// misses, the real module is bundled and the app dies at runtime with
// `SQLite is not defined`, while every unit test and type check stays green.
// That happened on Windows builds when the alias lookup compared backslash and
// forward-slash paths (2026-11-30).
//
// Not for the desktop bundle: since local mode became the desktop default
// (client-desktop/shims/*-dispatch.js) it carries the real SQLite service on
// purpose, to open the database itself until the user moves to a server.
//
// Usage: node scripts/check-client-bundle.ts <dir> [<dir>...]
const fs = require('fs');
const path = require('path');

const MARKERS = ['SQLite.Execute', 'SQLite.ExecuteNonQuery'];

function walk(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : [full];
    });
}

const dirs = process.argv.slice(2);
if (!dirs.length) {
    console.error('Usage: node scripts/check-client-bundle.ts <dir> [<dir>...]');
    process.exit(2);
}

let failed = false;
for (const dir of dirs) {
    if (!fs.existsSync(dir)) {
        console.error(`Bundle directory not found: ${dir}`);
        process.exit(2);
    }
    const files = walk(dir).filter((file) => file.endsWith('.js'));
    for (const file of files) {
        const text = fs.readFileSync(file, 'utf8');
        const hit = MARKERS.find((marker) => text.includes(marker));
        if (hit) {
            failed = true;
            console.error(`${file}: contains "${hit}" (an alias missed and the real SQLite service was bundled)`);
        }
    }
    console.log(`Checked ${files.length} JS files in ${dir}`);
}
// exitCode, not process.exit(): with stdout on a pipe (CI), Node 26.13.1 hung
// in shutdown after process.exit() in about one run in seven, holding the job
// until its timeout. Reproduced on Linux; a natural exit never hung.
process.exitCode = failed ? 1 : 0;
