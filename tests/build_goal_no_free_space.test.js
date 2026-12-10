import test from 'node:test';
import assert from 'node:assert/strict';
import { BuildGoal } from '../src/agent/npc/build_goal.js';
import Vec3 from 'vec3';

test('construction goal reports no build site instead of dereferencing a missing position', async () => {
    const agent = {
        bot: {findBlocks: () => []},
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };
    const goal = new BuildGoal(agent);
    const construction = {
        offset: 0,
        blocks: [
            [
                ['stone', 'stone'],
                ['stone', 'stone'],
            ],
        ],
    };

    const result = await goal.executeNext(construction);

    assert.equal(result.position, null);
    assert.equal(result.acted, false);
    assert.match(result.error, /No suitable free space/);
});

test('construction goal does not count unloaded block data as completed', async () => {
    const agent = {
        bot: {
            inventory: {slots: []},
            blockAt: () => null,
        },
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };
    const goal = new BuildGoal(agent);
    const construction = {
        offset: 0,
        blocks: [
            [
                ['stone', 'stone'],
                ['stone', 'stone'],
            ],
        ],
    };

    const result = await goal.executeNext(construction, new Vec3(0, 64, 0), 0);

    assert.equal(result.blocked, true);
    assert.equal(result.acted, false);
    assert.match(result.error, /World data is not loaded/);
});

test('build goal propagates failed block actions instead of treating them as success', async () => {
    const agent = {
        isIdle: () => true,
        actions: {runAction: async () => ({success: false, interrupted: false})},
    };
    const goal = new BuildGoal(agent);

    assert.equal(await goal.wrapSkill(async () => false), false);
});

test('construction decrements available inventory after each successful placement', async () => {
    let firstBlockPlaced = false;
    const agent = {
        bot: {
            inventory: {
                slots: [{name: 'stone', count: 1}],
            },
            blockAt: position => ({name: position.x === 0 && firstBlockPlaced ? 'stone' : 'air'}),
        },
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => ({success: await fn() !== false, interrupted: false})},
    };
    const goal = new BuildGoal(agent);
    // Model a successful placement without depending on Mineflayer's action implementation.
    goal.wrapSkill = async () => {
        firstBlockPlaced = true;
        return true;
    };
    const construction = {
        offset: 0,
        blocks: [
            [
                ['stone', 'stone'],
            ],
        ],
    };

    const result = await goal.executeNext(construction, new Vec3(0, 64, 0), 0);

    assert.deepEqual(result.missing, {stone: 1});
});
