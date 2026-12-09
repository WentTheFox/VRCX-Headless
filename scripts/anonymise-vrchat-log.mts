#!/usr/bin/env node
/**
 * Writes an anonymised copy of a VRChat `output_log_*.txt`, so a recorded play can become a test fixture
 * (tests/fixtures/vrchat-logs/README.md).
 *
 * Usage: `node scripts/anonymise-vrchat-log.mts <output_log_*.txt> <out file> [--keep-names=<file>]`
 *
 * - `usr_`, `wrld_`, `avtr_`, `grp_`, `file_`, `inv_`, `not_` and `prnt_` ids become `<prefix>_00000000-0000-4000-8000-`
 *   plus 12 hex digits of an HMAC of the id. The key is random per run and never saved, so ids are stable within one
 *   file and cannot be linked back. Old 10-character user ids (`~private(8JoV9XEdpo)`) become `0000` plus 6 hex
 *   digits.
 * - Display names become `Player NNN`, world names `World NNN`, avatar names `Avatar NNN` and microphone names
 *   `Microphone NNN`, numbered in order of appearance. A world, avatar or microphone name listed in `--keep-names` (one
 *   per line: the owner's own) is kept.
 * - URLs keep their scheme and host and lose the rest; invite and request messages, instance nonces, IP addresses, Steam
 *   ids and the user folder in Windows, Wine and Unix paths are replaced too.
 *
 * It reads and writes only the two paths it is given, and refuses to write over its input.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FAKE_ID_PREFIX = '00000000-0000-4000-8000-';
/** What an old 10-character user id becomes. */
export const FAKE_LEGACY_ID = /^0000[0-9a-f]{6}$/;
/** The only user folder names an anonymised path may hold. */
export const FAKE_USER_FOLDERS = new Set(['user', 'steamuser']);

export type Kind = 'player' | 'world' | 'avatar' | 'device';

const LABELS: Record<Kind, string> = { player: 'Player', world: 'World', avatar: 'Avatar', device: 'Microphone' };

const LEGACY = '[0-9A-Za-z]{10}';
const USER_ID_OR_LEGACY = `(?:usr_[^)]*|${LEGACY})`;

/**
 * Lines that name someone or something, and which group holds the name. The anonymiser collects and replaces the
 * names they find; scripts/check-fixtures.mts checks that the player names in them are fake.
 */
export const NAMED: { pattern: RegExp; kinds: Kind[] }[] = [
    {
        pattern: new RegExp(`\\] OnPlayer(?:Joined|Left) (.+?)(?: \\(${USER_ID_OR_LEGACY}\\))?$`, 'd'),
        kinds: ['player']
    },
    { pattern: /Initialized PlayerAPI "(.+)" is (?:local|remote)/d, kinds: ['player'] },
    { pattern: new RegExp(`User Authenticated: (.+?) \\(${USER_ID_OR_LEGACY}\\)`, 'd'), kinds: ['player'] },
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
    { pattern: /\] Joining or Creating Room: (.+)$/d, kinds: ['world'] },
    { pattern: /worldName=([^,}]*)/d, kinds: ['world'] },
    { pattern: /uSpeak: SetInputDevice \d+ \(\d+ total\) '(.*)'$/d, kinds: ['device'] },
    { pattern: /uSpeak: SetInputDevice by name '(.*)' \(\d+ total\)/d, kinds: ['device'] }
];

/** Where an old 10-character user id stands: an instance's owner, a join or leave, a sign-in, a notification. */
export const LEGACY_ID_PLACES: RegExp[] = [
    new RegExp(`(~(?:private|friends|hidden)\\()(${LEGACY})(\\))`, 'g'),
    new RegExp(`(\\] OnPlayer(?:Joined|Left) .+ \\()(${LEGACY})(\\))$`, 'g'),
    new RegExp(`(User Authenticated: .+ \\()(${LEGACY})(\\))`, 'g'),
    new RegExp(`(user id:)(${LEGACY})(\\b)`, 'g')
];

/**
 * A user folder in a Windows, Wine or Unix path; group 2 is the folder name, spaces included, up to the next
 * separator, quote or the end of the line.
 */
const FOLDER_NAME = `([^\\\\/'"\\r\\n]+?)(?=[\\\\/'"]|$)`;
export const USER_FOLDERS: RegExp[] = [
    new RegExp(`([A-Za-z]:\\\\+Users\\\\+)${FOLDER_NAME}`, 'gi'),
    new RegExp(`((?:[A-Za-z]:)?[\\\\/]+home[\\\\/]+)${FOLDER_NAME}`, 'gi'),
    new RegExp(`(\\/Users\\/)${FOLDER_NAME}`, 'g')
];

export const ID = /\b(usr|wrld|avtr|grp|file|inv|not|prnt)_[0-9A-Za-z-]+/g;
// Any `user:password@` before the host is dropped with the path.
const URL_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)(?:[^\s/'"<>@]*@)?([^\s/'"<>(){}?#,@]+)[^\s'"<>]*/gi;
/** Credentials left in a URL. */
export const URL_USERINFO = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/'"<>@]+@/gi;
const NONCE = /~nonce\([^)]*\)/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Eight groups, or a `::` form. A clock time has three groups and no `::`, so it never matches.
const IPV6 =
    /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4})(?![\w:])/gi;
const STEAM_ID = /\b7656119\d{10}\b/g;
const MESSAGE_FIELD = /((?:invite|request|response)Message=)(.*?)(?=, \w+=|\}\})/g;
const NOTIFICATION_MESSAGE = /(, message: ")(.+?)(">)/g;

/** The timestamp and level every game line starts with: 34 characters, as LogWatcher reads it. */
const LINE_PREFIX = /^\d{4}\.\d\d\.\d\d \d\d:\d\d:\d\d \S+ +- {2}/;
const LEADING_TAGS = /^(?:\[[^\]]+\] *)+/;

/**
 * Wording LogWatcher parses. A name that happens to match one ("Video", "Joining") is not replaced there, or the line
 * would stop parsing.
 */
const KEYWORDS = [
    'Entering Room: ',
    'Joining or Creating Room: ',
    'Joining friend: ',
    'Joining ',
    'OnPlayerJoined',
    'OnPlayerLeftRoom',
    'OnPlayerLeft',
    'OnLeftRoom',
    'Destination fetching: ',
    'Successfully joined room',
    'Successfully left room',
    'Attempting to resolve URL',
    'Resolving URL',
    'Switching ',
    ' to avatar ',
    'Took screenshot to: ',
    'Attempting to load String from URL',
    'Attempting to load image from URL',
    'VRCApplication: ',
    'OnApplicationQuit at ',
    'HandleApplicationQuit at ',
    'uSpeak: ',
    'SetInputDevice',
    'OnAudioConfigurationChanged',
    'Received Notification: ',
    'Notification from username:',
    'User Authenticated: ',
    'Initialized PlayerAPI',
    ' is local',
    ' is remote',
    'Instantiated a (Clone [',
    'Portals/PortalInternalDynamic',
    'Started video load for URL: ',
    ', requested by ',
    'Syncing video to ',
    ' added URL ',
    'A vote kick has been initiated against ',
    'Vote to kick ',
    ' succeeded',
    'Received executive message: ',
    'You have been kicked',
    'Failed to join instance',
    'This instance will be reset in ',
    'spawned sticker',
    'Master is not sending any events! Moving to a new instance.',
    'RPC invoked SwitchAvatar on AvatarPedestal for ',
    'nowplaying',
    'VR Disabled',
    'Initializing XR Failed.',
    'Initializing VRSDK.',
    'STEAMVR HMD Model: ',
    'Could not Start OSC',
    'Attempted to play an untrusted URL',
    'Maximum number (384) of shader global keywords exceeded',
    'Sending Get request to '
];

export interface AnonymiseOptions {
    /** HMAC key for ids; random when omitted. Tests pass one to get stable output. */
    key?: Buffer;
    /** World, avatar and microphone names to keep as they are. */
    keepNames?: Iterable<string>;
}

/** Character ranges of a line that a whole-word name replacement must leave alone. */
function protectedSpans(line: string, tags: Set<string>): [number, number][] {
    const spans: [number, number][] = [];
    const prefix = LINE_PREFIX.exec(line);
    if (prefix) {
        spans.push([0, prefix[0].length]);
    }
    for (const match of line.matchAll(/\[[^\]]*\]/g)) {
        if (tags.has(match[0])) {
            spans.push([match.index, match.index + match[0].length]);
        }
    }
    for (const keyword of KEYWORDS) {
        for (let at = line.indexOf(keyword); at >= 0; at = line.indexOf(keyword, at + 1)) {
            spans.push([at, at + keyword.length]);
        }
    }
    return spans;
}

/** Whether `start`..`end` overlaps any of `spans`. */
function overlaps(spans: [number, number][], start: number, end: number): boolean {
    return spans.some(([from, to]) => start < to && end > from);
}

export function anonymiseLog(text: string, options: AnonymiseOptions = {}): string {
    const key = options.key ?? randomBytes(32);
    const keep = new Set(options.keepNames ?? []);
    const hmac = (value: string) => createHmac('sha256', key).update(value).digest('hex');
    const names = new Map<Kind, Map<string, string>>(Object.keys(LABELS).map((kind) => [kind as Kind, new Map()]));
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
        return `${prefix}_${FAKE_ID_PREFIX}${hmac(id).slice(0, 12)}`;
    };
    const scrub = (line: string) => {
        let out = line
            .replace(URL_PATTERN, (_, scheme, host) => `${scheme}${host.replace(IPV4, '192.0.2.1')}/`)
            .replace(ID, fakeId)
            .replace(NONCE, (nonce) => `~nonce(${hmac(nonce)})`)
            .replace(MESSAGE_FIELD, '$1message')
            .replace(NOTIFICATION_MESSAGE, '$1message$3')
            .replace(IPV4, '192.0.2.1')
            .replace(IPV6, (address) => (/[0-9a-f]/i.test(address) ? '2001:db8::1' : address))
            .replace(STEAM_ID, '76561190000000000');
        for (const place of LEGACY_ID_PLACES) {
            out = out.replace(place, (_, before, id, after) =>
                FAKE_LEGACY_ID.test(id) ? `${before}${id}${after}` : `${before}0000${hmac(id).slice(0, 6)}${after}`
            );
        }
        for (const folder of USER_FOLDERS) {
            out = out.replace(folder, (_, before, name) => `${before}${FAKE_USER_FOLDERS.has(name) ? name : 'user'}`);
        }
        return out;
    };

    // Split keeping the line endings, so a CRLF file stays CRLF and a missing final newline stays missing.
    const parts = text.split(/(\r?\n)/);
    const lines = parts.filter((_, i) => i % 2 === 0).map(scrub);

    // First pass: every name in a line that names one, in order of appearance, and the tags lines start with.
    const tags = new Set<string>();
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
        const prefix = LINE_PREFIX.exec(line);
        const leading = prefix && LEADING_TAGS.exec(line.slice(prefix[0].length));
        for (const tag of leading?.[0].match(/\[[^\]]+\]/g) ?? []) {
            tags.add(tag);
        }
    }

    // Names also turn up in free text (chat boxes, world logs), so they are replaced wherever they stand as a whole
    // word too, except names so short or so id-like that they would hit unrelated text (those only where a pattern
    // finds them), and never inside the line's prefix, a tag or wording LogWatcher parses.
    const everywhere = new Map<string, string>();
    for (const kind of ['avatar', 'world', 'player'] as Kind[]) {
        for (const [name, fake] of names.get(kind)) {
            if (name !== fake && name.length >= 4 && !/^[0-9a-f-]+$/i.test(name)) {
                everywhere.set(name, fake);
            }
        }
    }
    const escaped = [...everywhere.keys()]
        .toSorted((a, b) => b.length - a.length)
        .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const anywhere = escaped.length
        ? new RegExp(`(?<![\\p{L}\\p{N}_])(?:${escaped.join('|')})(?![\\p{L}\\p{N}_])`, 'gu')
        : null;

    const anonymiseLine = (line: string) => {
        // Every in-place name is found in the line as it stands, then all are written at once, so a fake written
        // for one name ("Player 001") is never read again as another player's real name.
        const edits: { start: number; end: number; text: string }[] = [];
        for (const { pattern, kinds } of NAMED) {
            const match = pattern.exec(line);
            kinds.forEach((kind, group) => {
                const span = match?.indices[group + 1];
                if (
                    span &&
                    !overlaps(
                        edits.map((edit) => [edit.start, edit.end]),
                        span[0],
                        span[1]
                    )
                ) {
                    edits.push({ start: span[0], end: span[1], text: nameOf(kind, match[group + 1]) });
                }
            });
        }
        edits.sort((a, b) => a.start - b.start);
        let out = '';
        let from = 0;
        const written: [number, number][] = [];
        for (const edit of edits) {
            out += line.slice(from, edit.start);
            written.push([out.length, out.length + edit.text.length]);
            out += edit.text;
            from = edit.end;
        }
        out += line.slice(from);
        if (!anywhere) {
            return out;
        }
        // One pass, and never over a name written above.
        const spans = [...protectedSpans(out, tags), ...written];
        return out.replace(anywhere, (name, offset: number) =>
            overlaps(spans, offset, offset + name.length) ? name : everywhere.get(name)
        );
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
