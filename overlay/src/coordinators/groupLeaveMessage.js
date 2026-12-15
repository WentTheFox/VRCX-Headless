// Fork (VRCX-Headless): tells a deleted group apart from one that was left.
//
// Deleting a group first removes its members, which looks exactly like leaving:
// VRChat still answers for the group, with the membership gone. Only later does
// it answer 404 (seen live: 200 and `inactive` a second after `group-left`,
// 404 the next day). So a group that still answers is asked about again.
import { failedGetRequests, request } from '../services/request';

/** Waits between asking again, for a group VRChat still answers for. */
export const RECHECK_DELAYS_MS = [15_000, 45_000];

/** Whether VRChat answers "no such group" right now; other failures count as no. */
export async function isGroupGone(groupId) {
    const endpoint = `groups/${groupId}`;
    // request() fails a repeat of a recent 404/403 without asking, which would hide the status.
    failedGetRequests.delete(endpoint);
    try {
        await request(endpoint, { method: 'GET', params: { includeRoles: false } });
        return false;
    } catch (err) {
        return err?.status === 404;
    }
}

/**
 * The message for a group the current user is no longer in. Takes up to the sum
 * of `RECHECK_DELAYS_MS` for a group that was really left.
 *
 * @param {string} groupId
 * @param {boolean} gone VRChat already answered 404
 * @returns {Promise<string>}
 */
export async function groupLeaveMessage(groupId, gone) {
    for (const delay of RECHECK_DELAYS_MS) {
        if (gone) {
            break;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        gone = await isGroupGone(groupId);
    }
    return gone ? 'Group deleted' : 'Left group';
}
