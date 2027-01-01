// SPDX-License-Identifier: CC0-1.0
// A protected or unbreakable block can make mineflayer-pathfinder reject the same dig
// repeatedly. The executor must bound those retries and release its goal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import blockFactory from 'prismarine-block';
import pf from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);
const Block = blockFactory(VERSION);

function makeBot() {
    const bot = new EventEmitter();
    let digAttempts = 0;
    const failed = [];

    Object.assign(bot, {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            velocity: new Vec3(0, 0, 0),
            onGround: true,
            effects: {},
            isInWater: false,
            isInLava: false,
        },
        inventory: { items: () => [], slots: [] },
        entities: {},
        clearControlStates() {},
        setControlState() {},
        stopDigging() {},
        blockAt(position) {
            const block = Block.fromStateId(registry.blocksByName.stone.defaultState, 0);
            block.position = position.clone();
            return block;
        },
        dig() {
            digAttempts++;
            return Promise.reject(new Error('block update rejected the dig'));
        },
    });

    pf.pathfinder(bot);
    // Isolate the executor from A* so every tick attempts the same target block.
    bot.pathfinder.getPathFromTo = function * () {
        yield {
            result: {
                status: 'success',
                path: [{
                    x: 1,
                    y: 64,
                    z: 0,
                    toBreak: [{ x: 1, y: 64, z: 0 }],
                    toPlace: [],
                }],
            },
            astarContext: null,
        };
    };
    bot.on('pathfinder_dig_failed', event => failed.push(event));

    return {
        bot,
        failed,
        get digAttempts() { return digAttempts; },
    };
}

const goal = () => ({
    isValid: () => true,
    hasChanged: () => false,
    isEnd: () => false,
});

const tick = async bot => {
    bot.emit('physicsTick');
    await new Promise(resolve => setImmediate(resolve));
};

test('stops after three failed digs at the same block instead of retrying forever', async () => {
    const state = makeBot();
    state.bot.pathfinder.setGoal(goal());

    await tick(state.bot);
    assert.equal(state.digAttempts, 1);
    assert.ok(state.bot.pathfinder.goal, 'the first failed dig may replan');

    await tick(state.bot);
    assert.equal(state.digAttempts, 2);
    assert.ok(state.bot.pathfinder.goal, 'the second failed dig may replan');

    await tick(state.bot);
    assert.equal(state.digAttempts, 3);
    assert.equal(state.bot.pathfinder.goal, null, 'the failed navigation goal is released');
    assert.equal(state.failed.length, 1);
    assert.equal(state.failed[0].attempts, 3);
    assert.deepEqual(
        [state.failed[0].position.x, state.failed[0].position.y, state.failed[0].position.z],
        [1, 64, 0],
    );
});

test('a new goal starts a fresh failed-dig budget', async () => {
    const state = makeBot();
    state.bot.pathfinder.setGoal(goal());

    await tick(state.bot);
    assert.equal(state.digAttempts, 1);

    state.bot.pathfinder.setGoal(goal());
    await tick(state.bot);

    assert.equal(state.digAttempts, 2);
    assert.ok(state.bot.pathfinder.goal, 'the new goal gets its own retry budget');
    assert.equal(state.failed.length, 0);
});
