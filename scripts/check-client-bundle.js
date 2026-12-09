// Fails when a built client bundle still contains the native SQLite binding.
//
// The split clients must never open SQLite themselves: `src/services/sqlite.js`
// (the only `window.SQLite` caller) is reachable only through the aliased
// `config.js`/`database` modules (client-web/aliases.js,
// client-desktop/aliases.js). If an alias silently misses, the real module is
// bundled and the app dies at runtime with `SQLite is not defined`, while every
// unit test and type check stays green. That happened on Windows builds when
// the alias lookup compared backslash and forward-slash paths (2026-11-30).
//
// Usage: node build-scripts/check-client-bundle.js <dir> [<dir>...]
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
    console.error('Usage: node build-scripts/check-client-bundle.js <dir> [<dir>...]');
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
process.exit(failed ? 1 : 0);
