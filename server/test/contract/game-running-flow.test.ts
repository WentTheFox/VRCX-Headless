/**
 * The device session tests run a stand-in for upstream's game-running flow
 * (`fakeGame` in `server/test/ingest/fixtures.ts`), and what they prove holds
 * only while the stand-in does what upstream does, in upstream's order. This
 * reads upstream's flow and pins that order: the flag set before the change
 * flow runs; on a start, the session marked started; on a stop, the session's
 * length stored before it is marked stopped, which clears the avatar swap
 * time before the avatar's wear time is counted (so a stop counts none); and
 * the reset flow after either. When this fails, bring the stand-in into line
 * with upstream, then update the order here.
 */
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { findFunction, parseUpstream } from './scan.ts';

/** The names of the calls in a function, in source order. */
function callsIn(node: ts.Node): string[] {
    const names: string[] = [];
    const visit = (child: ts.Node) => {
        if (ts.isCallExpression(child)) {
            const callee = child.expression;
            if (ts.isIdentifier(callee)) {
                names.push(callee.text);
            } else if (ts.isPropertyAccessExpression(callee)) {
                names.push(callee.name.text);
            }
        }
        ts.forEachChild(child, visit);
    };
    visit(node);
    return names;
}

/** The calls of `wanted` in the order they appear, each once. */
function orderOf(node: ts.Node, wanted: readonly string[]): string[] {
    return [...new Set(callsIn(node).filter((name) => wanted.includes(name)))];
}

function upstreamFunction(file: string, name: string): ts.Node {
    const fn = findFunction(parseUpstream(file), name);
    expect(fn, `${name} not found in ${file}`).toBeDefined();
    return fn;
}

describe("upstream's game-running flow, as the ingest tests' stand-in runs it", () => {
    it('sets the flag before running the change flow, and does nothing with the game log disabled', () => {
        const fn = upstreamFunction('coordinators/gameCoordinator.js', 'runUpdateIsGameRunningFlow');
        expect(orderOf(fn, ['setIsGameRunning', 'runGameRunningChangedFlow'])).toEqual([
            'setIsGameRunning',
            'runGameRunningChangedFlow'
        ]);
        expect(fn.getText()).toMatch(/if \(advancedSettingsStore\.gameLogDisabled\) \{\s*return;\s*\}/);
    });

    it('stores the session, marks it stopped and then counts wear time, and resets the location after', () => {
        const fn = upstreamFunction('coordinators/gameCoordinator.js', 'runGameRunningChangedFlow');
        expect(
            orderOf(fn, [
                'markCurrentUserGameStarted',
                'setLastSession',
                'markCurrentUserGameStopped',
                'addAvatarWearTime',
                'runLastLocationResetFlow'
            ])
        ).toEqual([
            'markCurrentUserGameStarted',
            'setLastSession',
            'markCurrentUserGameStopped',
            'addAvatarWearTime',
            'runLastLocationResetFlow'
        ]);
    });

    it('clears the avatar swap time when the session is marked stopped, so a stop counts no wear time', () => {
        const stopped = upstreamFunction('stores/user.js', 'markCurrentUserGameStopped').getText();
        expect(stopped).toMatch(/\$previousAvatarSwapTime = null/);
        const wear = upstreamFunction('coordinators/avatarCoordinator.js', 'addAvatarWearTime').getText();
        expect(wear).toMatch(/if \(!userStore\.currentUser\.\$previousAvatarSwapTime \|\|/);
    });
});
