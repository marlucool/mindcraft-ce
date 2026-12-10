// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const patch = readFileSync(new URL('../patches/mineflayer-pathfinder+2.4.5.patch', import.meta.url), 'utf8');

test('a rejected door or gate activation resets the stale pathfinder interaction', () => {
    const activationStart = patch.indexOf('bot.activateBlock(activationBlock)');
    assert.notEqual(activationStart, -1, 'expected the useOne activation handler in the dependency patch');

    const resetIndex = patch.indexOf("+          resetPath('use_one_error')", activationStart);
    assert.notEqual(resetIndex, -1, 'a failed useOne action must reset pathfinder state');
    assert.ok(resetIndex - activationStart < 1000, 'the reset must be in the useOne activation handler');
});


test('retains the upstream compatibility default for path shortcuts', () => {
    assert.match(patch, /\+\s*bot\.pathfinder\.enablePathShortcut = false/);
});

test('trapdoor interactions revalidate the target and current open state before clicking', () => {
    const activationStart = patch.indexOf('const activationBlock = bot.blockAt(new Vec3(placingBlock.x');
    assert.notEqual(activationStart, -1, 'expected execution-time block state check');

    const targetCheck = patch.indexOf('placingBlock.expectedBlockType', activationStart);
    const openStateCheck = patch.indexOf('placingBlock.expectedOpen === false && activationProperties.open === true', activationStart);
    const changedStateCheck = patch.indexOf('activationProperties.open !== placingBlock.expectedOpen', activationStart);
    const activate = patch.indexOf('bot.activateBlock(activationBlock)', activationStart);
    assert.ok(targetCheck > activationStart, 'must compare the block against the planned target');
    assert.ok(openStateCheck > targetCheck, 'must skip clicking if another actor already opened it');
    assert.ok(changedStateCheck > openStateCheck, 'must reject an unrecognised state change');
    assert.ok(activate > changedStateCheck, 'must validate the current block before clicking');

    const plannedAction = patch.indexOf('expectedBlockType: ceiling.type, expectedOpen: false');
    assert.notEqual(plannedAction, -1, 'the climb transition must retain its planned trapdoor identity and state');
});
