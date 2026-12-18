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

test('a one-block construction searches for and finds a build site', async () => {
    const candidate = new Vec3(4, 64, 4);
    const support = {
        name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
        drops: [], diggable: false,
    };
    const bot = {
        entity: {position: new Vec3(-4, 64, -4), width: 0.6, height: 1.8},
        inventory: {slots: []},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: position => position.y === 63
            ? support
            : {name: 'air', boundingBox: 'empty', shapes: []},
    };
    const agent = {
        bot,
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };

    const result = await new BuildGoal(agent).executeNext({
        offset: 0,
        blocks: [[['stone']]],
    }, null, 0);

    assert.deepEqual(result.position, candidate);
    assert.deepEqual(result.missing, {stone: 1});
});

test('a build site must fit the complete footprint, not a smaller fallback square', async () => {
    const candidate = new Vec3(4, 64, 4);
    const support = {
        name: 'dirt', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
        drops: [1], diggable: true,
    };
    const bot = {
        entity: {position: new Vec3(-4, 64, -4), width: 0.6, height: 1.8},
        inventory: {slots: []},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: position => {
            if (position.y === 63) return support;
            if (position.y === 64 && position.x === 5 && position.z === 4) {
                return {name: 'stone', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]]};
            }
            return {name: 'air', boundingBox: 'empty', shapes: []};
        },
    };
    const agent = {
        bot,
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };

    const result = await new BuildGoal(agent).executeNext({
        offset: 0,
        blocks: [[['stone', 'stone'], ['stone', 'stone']]],
    }, null, 0);

    assert.equal(result.position, null);
    assert.match(result.error, /complete construction footprint/);
});

test('quarter-turn builds swap rectangular footprint dimensions and map source blocks correctly', async () => {
    const candidate = new Vec3(4, 64, 4);
    const support = {
        name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
        drops: [], diggable: false,
    };
    const checkedTargets = new Map();
    const bot = {
        entity: {position: new Vec3(-4, 64, -4), width: 0.6, height: 1.8},
        inventory: {slots: []},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: position => {
            if (position.y === 63) return support;
            if (position.y === 64) checkedTargets.set(`${position.x},${position.z}`, [position.x, position.z]);
            return {name: 'air', boundingBox: 'empty', shapes: []};
        },
    };
    const agent = {
        bot,
        isIdle: () => true,
        actions: {runAction: async (_label, fn) => fn()},
    };

    const result = await new BuildGoal(agent).executeNext({
        offset: 0,
        blocks: [[['stone'], ['dirt']]],
    }, null, 1);

    assert.deepEqual(result.position, candidate);
    assert.deepEqual(result.missing, {dirt: 1, stone: 1});
    assert.deepEqual([...checkedTargets.values()], [[4, 4], [5, 4]]);
});
