/**
 * Which VRChat pipeline frames the server relays to clients as they arrived
 * (`vrc` messages), and which it will instead turn into messages of its own
 * once it handles them itself: docs/specs/single-owner-sync/05-commit-gate.md §6.
 *
 * Every `case` label of upstream's `handlePipeline` is on exactly one list;
 * `server/test/contract/relay-policy.test.ts` fails when upstream adds,
 * renames or removes one, so the decision is made here, at the sync.
 */

/** Relayed verbatim; each client runs upstream's handler on it. */
export const RAW_TYPES = [
    'notification-v2',
    'notification-v2-delete',
    'notification-v2-update',
    'see-notification',
    'hide-notification',
    'response-notification',
    'friend-add',
    'friend-delete',
    'friend-online',
    'friend-active',
    'friend-offline',
    'friend-update',
    'friend-location',
    'user-update',
    'user-location',
    'group-joined',
    'group-left',
    'group-role-updated',
    'group-member-updated',
    'instance-queue-joined',
    'instance-queue-position',
    'instance-queue-ready',
    'instance-queue-left',
    'content-refresh',
    'instance-closed',
    'economy-update'
] as const;

/** Handled on the server, which publishes the result as a message of its own. */
export const DERIVED_TYPES = ['notification'] as const;

/**
 * Derived types still relayed raw: until the server answers invites and
 * requests itself, each client keeps upstream's handler for them and with
 * it the automatic replies. Emptied when the server builds their messages.
 */
export const DERIVED_STILL_RAW: readonly string[] = ['notification'];

export type RelayPolicy = 'raw' | 'derived' | 'unknown';

const raw: ReadonlySet<string> = new Set(RAW_TYPES);
const derived: ReadonlySet<string> = new Set(DERIVED_TYPES);

/** How the server relays a pipeline frame of this type. */
export function relayPolicy(type: string): RelayPolicy {
    if (raw.has(type) || DERIVED_STILL_RAW.includes(type)) {
        return 'raw';
    }
    return derived.has(type) ? 'derived' : 'unknown';
}
