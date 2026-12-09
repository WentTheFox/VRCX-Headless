#!/usr/bin/env node
/**
 * Writes an anonymised copy of a VRChat `output_log_*.txt`, so a recorded play can become a test fixture
 * (tests/fixtures/vrchat-logs/README.md).
 *
 * Usage: `node scripts/anonymise-vrchat-log.mts <output_log_*.txt> <out file> [--keep-names=<file>]`
 *
 * - `usr_`, `wrld_`, `avtr_`, `grp_`, `file_`, `inv_` and `not_` ids become `<prefix>_00000000-0000-4000-8000-` plus 12
 *   hex digits of an HMAC of the id. The key is random per run and never saved, so ids are stable within one file and
 *   cannot be linked back.
 * - Display names become `Player NNN`, world names `World NNN` and avatar names `Avatar NNN`, numbered in order of
 *   appearance. A world or avatar name listed in `--keep-names` (one per line: the owner's own) is kept.
 * - URLs keep their scheme and host and lose the rest; instance nonces, IPv4 addresses, Steam ids and the user folder in
 *   Windows and Linux paths are replaced too.
 *
 * It reads and writes only the two paths it is given, and refuses to write over its input.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FAKE_ID_PREFIX = '00000000-0000-4000-8000-';

type Kind = 'player' | 'world' | 'avatar';

const LABELS: Record<Kind, string> = { player: 'Player', world: 'World', avatar: 'Avatar' };

/**
 * Lines that name someone or something, and which group holds the name. Both passes use them: the first collects
 * the names, the second replaces them in place. The game writes a line's level and a 34-character prefix first.
 */
const NAMED: { pattern: RegExp; kinds: Kind[] }[] = [
    { pattern: /\] OnPlayer(?:Joined|Left) (.+?)(?: \(usr_[^)]*\))?$/d, kinds: ['player'] },
    { pattern: /Initialized PlayerAPI "(.+)" is (?:local|remote)/d, kinds: ['player'] },
    { pattern: /User Authenticated: (.+?) \(usr_[^)]*\)/d, kinds: ['player'] },
    { pattern: /\] Switching (.+) to avatar (.+)$/d, kinds: ['player', 'avatar'] },
    { pattern: /\[StickersManager\] User usr_\S+ \((.+)\) spawned sticker/d, kinds: ['player'] },
    { pattern: /, requested by (.+)$/d, kinds: ['player'] },
    { pattern: / - {2}User (.+?) added URL /d, kinds: ['player'] },
    { pattern: /Notification from username:(.+?), sender user id/d, kinds: ['player'] },
    { pattern: /A vote kick has been initiated against (.+), do you agree\?/d, kinds: ['player'] },
    { pattern: /Vote to kick (.+) succeeded/d, kinds: ['player'] },
    { pattern: /Removed player \d+ \/ (.+)$/d, kinds: ['player'] },
    { pattern: /\] Unregistering (.+)$/d, kinds: ['player'] },
    { pattern: /RPC invoked \S+ on .+ for (.+?)(?::|$)/d, kinds: ['player'] },
    { pattern: /\] Entering Room: (.+)$/d, kinds: ['world'] },
    { pattern: /\] Joining or Creating Room: (.+)$/d, kinds: ['world'] }
];

const ID = /\b(usr|wrld|avtr|grp|file|inv|not)_[0-9A-Za-z-]+/g;
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/'"<>(){}?#,]+)[^\s'"<>]*/gi;
const NONCE = /~nonce\([^)]*\)/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const STEAM_ID = /\b7656119\d{10}\b/g;
const WINDOWS_USER_FOLDER = /([A-Za-z]:\\+Users\\+)[^\\]+/gi;
const UNIX_USER_FOLDER = /(\/home\/|\/Users\/)[^/\s]+/g;

export interface AnonymiseOptions {
    /** HMAC key for ids; random when omitted. Tests pass one to get stable output. */
    key?: Buffer;
    /** World and avatar names to keep as they are. */
    keepNames?: Iterable<string>;
}

export function anonymiseLog(text: string, options: AnonymiseOptions = {}): string {
    const key = options.key ?? randomBytes(32);
    const keep = new Set(options.keepNames ?? []);
    const names = new Map<Kind, Map<string, string>>([
        ['player', new Map()],
        ['world', new Map()],
        ['avatar', new Map()]
    ]);
    const nameOf = (kind: Kind, name: string) => {
        if (kind !== 'player' && keep.has(name)) {
            return name;
        }
        const map = names.get(kind);
        let fake = map.get(name);
        if (fake === undefined) {
            fake = `${LABELS[kind]} ${String(map.size + 1).padStart(3, '0')}`;
            map.set(name, fake);
        }
        return fake;
    };

    const fakeId = (id: string) => {
        const prefix = id.slice(0, id.indexOf('_'));
        const digest = createHmac('sha256', key).update(id).digest('hex').slice(0, 12);
        return `${prefix}_${FAKE_ID_PREFIX}${digest}`;
    };
    const scrub = (line: string) =>
        line
            .replace(URL_PATTERN, (_, scheme, host) => `${scheme}${host.replace(IPV4, '192.0.2.1')}/`)
            .replace(ID, fakeId)
            .replace(NONCE, (nonce) => `~nonce(${createHmac('sha256', key).update(nonce).digest('hex')})`)
            .replace(IPV4, '192.0.2.1')
            .replace(STEAM_ID, '76561190000000000')
            .replace(WINDOWS_USER_FOLDER, '$1user')
            .replace(UNIX_USER_FOLDER, '$1user');

    // Split keeping the line endings, so a CRLF file stays CRLF and a missing final newline stays missing.
    const parts = text.split(/(\r?\n)/);
    const lines = parts.filter((_, i) => i % 2 === 0).map(scrub);

    // First pass: every name in a line that names one, in order of appearance.
    for (const line of lines) {
        for (const { pattern, kinds } of NAMED) {
            const match = pattern.exec(line);
            kinds.forEach((kind, group) => {
                const name = match?.[group + 1];
                if (name) {
                    nameOf(kind, name);
                }
            });
        }
    }

    // Names also turn up in free text (chat boxes, world logs), so they are replaced wherever they stand as a whole
    // word too, except names so short or so id-like that they would hit unrelated text: those only where a pattern
    // finds them.
    const everywhere = new Map<string, string>();
    for (const kind of ['avatar', 'world', 'player'] as Kind[]) {
        for (const [name, fake] of names.get(kind)) {
            if (name !== fake && name.length >= 4 && !/^[0-9a-f-]+$/i.test(name)) {
                everywhere.set(name, fake);
            }
        }
    }
    const escaped = [...everywhere.keys()]
        .sort((a, b) => b.length - a.length)
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const anywhere = escaped.length
        ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu')
        : null;

    const anonymiseLine = (line: string) => {
        let out = line;
        for (const { pattern, kinds } of NAMED) {
            const match = pattern.exec(out);
            if (!match) {
                continue;
            }
            // Right to left, so the earlier group's indices stay valid.
            for (let group = kinds.length; group >= 1; group--) {
                const span = match.indices[group];
                if (span) {
                    out = out.slice(0, span[0]) + nameOf(kinds[group - 1], match[group]) + out.slice(span[1]);
                }
            }
        }
        // A name replaced in place above is already fake, and fakes are never in `everywhere`.
        return anywhere ? out.replace(anywhere, (name) => everywhere.get(name)) : out;
    };

    let line = 0;
    return parts.map((part, i) => (i % 2 === 0 ? anonymiseLine(lines[line++]) : part)).join('');
}

export function main(argv: string[], io = { log: console.log, error: console.error }): number {
    const keepArg = argv.find((arg) => arg.startsWith('--keep-names='));
    const paths = argv.filter((arg) => !arg.startsWith('--'));
    if (paths.length !== 2) {
        io.error('Usage: node scripts/anonymise-vrchat-log.mts <output_log_*.txt> <out file> [--keep-names=<file>]');
        return 2;
    }
    const [input, output] = paths.map((path) => resolve(path));
    if (input === output) {
        io.error('Refusing to write over the input log.');
        return 2;
    }
    const keepNames = keepArg
        ? readFileSync(keepArg.slice('--keep-names='.length), 'utf8')
              .split(/\r?\n/)
              .map((name) => name.trim())
              .filter(Boolean)
        : [];
    writeFileSync(output, anonymiseLog(readFileSync(input, 'utf8'), { keepNames }));
    io.log(`Anonymised copy written to ${output}. Read it through before committing it.`);
    return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    process.exitCode = main(process.argv.slice(2));
}
