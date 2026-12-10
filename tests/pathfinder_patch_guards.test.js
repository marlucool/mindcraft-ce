// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const patch = readFileSync(new URL('../patches/mineflayer-pathfinder+2.4.5.patch', import.meta.url), 'utf8');

test('a rejected door or gate activation resets the stale pathfinder interaction', () => {
    const activationStart = patch.indexOf('bot.activateBlock(bot.blockAt(new Vec3(placingBlock.x');
    assert.notEqual(activationStart, -1, 'expected the useOne activation handler in the dependency patch');

    const resetIndex = patch.indexOf("+          resetPath('use_one_error')", activationStart);
    assert.notEqual(resetIndex, -1, 'a failed useOne action must reset pathfinder state');
    assert.ok(resetIndex - activationStart < 1000, 'the reset must be in the useOne activation handler');
});


test('retains the upstream compatibility default for path shortcuts', () => {
    assert.match(patch, /\+\s*bot\.pathfinder\.enablePathShortcut = false/);
});

test('does not close a trapdoor that opened after the path was planned', () => {
    const activationStart = patch.indexOf('const activationBlock = bot.blockAt(new Vec3(placingBlock.x');
    assert.notEqual(activationStart, -1, 'expected execution-time block state check');
    const openStateCheck = patch.indexOf('activationProperties.open === true', activationStart);
    const activate = patch.indexOf('bot.activateBlock(activationBlock)', activationStart);
    assert.ok(openStateCheck > activationStart, 'must read the latest open state before clicking');
    assert.ok(activate > openStateCheck, 'must only activate after the already-open check');
    const guard = patch.slice(activationStart, activate);
    assert.ok(guard.includes('lockUseBlock.release()'));
    assert.ok(guard.includes('nextPoint.toPlace.shift()'));
});
