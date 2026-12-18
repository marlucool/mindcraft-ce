// SPDX-License-Identifier: CC0-1.0
// A block update for the block the pathfinder is currently breaking is expected.
// It must not invalidate the route or abort the active dig.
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

function makeBlock(name, position) {
    const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0);
    block.position = position.clone();
    return block;
}

function makeBot() {
    const bot = new EventEmitter();
    let resolveDig;
    let digCalls = 0;
    let stopDiggingCalls = 0;
    Object.assign(bot, {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            velocity: new Vec3(0, 0, 0),
            onGround: true,
            effects: {},
            yaw: 0,
            pitch: 0,
            isInWater: false,
            isInLava: false,
        },
        inventory: { items: () => [], slots: [] },
        entities: {},
        clearControlStates() {},
        setControlState() {},
        stopDigging() { stopDiggingCalls++; },
        blockAt(position) {
            return makeBlock('stone', position.floored());
        },
        dig() {
            digCalls++;
            return new Promise(resolve => { resolveDig = resolve; });
        },
    });

    pf.pathfinder(bot);
    bot.pathfinder.getPathTo = () => ({
        status: 'success',
        path: [{
            x: 1,
            y: 64,
            z: 0,
            toBreak: [{ x: 1, y: 64, z: 0 }],
            toPlace: [],
        }],
    });

    return {
        bot,
        get digCalls() { return digCalls; },
        get stopDiggingCalls() { return stopDiggingCalls; },
        finishDig() { resolveDig(); },
    };
}

const goal = () => ({
    isValid: () => true,
    hasChanged: () => false,
    isEnd: () => false,
});

test('the pathfinder ignores the blockUpdate produced by its own active dig', async () => {
    const state = makeBot();
    state.bot.pathfinder.setGoal(goal());
    state.bot.emit('physicsTick');
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(state.digCalls, 1);
    let resets = 0;
    state.bot.on('path_reset', () => resets++);

    const position = new Vec3(1, 64, 0);
    state.bot.emit('blockUpdate',
        makeBlock('stone', position),
        makeBlock('air', position),
    );

    assert.equal(state.stopDiggingCalls, 0);
    assert.equal(resets, 0);
    assert.ok(state.bot.pathfinder.goal);

    state.finishDig();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(state.bot.pathfinder.goal);
});
