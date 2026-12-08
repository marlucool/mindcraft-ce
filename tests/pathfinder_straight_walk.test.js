// SPDX-License-Identifier: CC0-1.0
// Straight, collision-free routes should not force the bot to turn at every A* node.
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
    const controls = {
        forward: false, back: false, left: false, right: false,
        jump: false, sprint: false, sneak: false,
    };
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
        inventory: { items: () => [], slots: Array(46).fill(null) },
        entities: {},
        controlState: controls,
        clearControlStates() {},
        setControlState(name, value) { controls[name] = value; },
        blockAt(position) {
            const p = position.floored();
            const name = p.y < 64 ? 'stone' : p.y <= 65 ? 'air' : 'stone';
            const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0);
            block.position = p;
            return block;
        },
        physics: {
            simulatePlayer(state) {
                if (state.control.forward) {
                    const speed = state.control.sprint ? 0.3 : 0.1;
                    state.pos.x += -Math.sin(state.yaw) * speed;
                    state.pos.z += -Math.cos(state.yaw) * speed;
                }
                state.onGround = true;
            },
        },
    });
    pf.pathfinder(bot);
    return bot;
}

function search(bot) {
    let last;
    const generator = bot.pathfinder.getPathFromTo(
        bot.pathfinder.movements,
        bot.entity.position,
        new pf.goals.GoalBlock(5, 64, 5),
        { timeout: 2000 },
    );
    for (const item of generator) last = item.result;
    return last;
}

test('physics-validated path shortening removes needless turns on open straight-line travel', () => {
    const bot = makeBot();
    bot.pathfinder.enablePathShortcut = false;
    const original = search(bot);
    assert.equal(original.status, 'success');
    assert.ok(original.path.length >= 4, 'the unsmoothed A* route contains intermediate nodes');

    bot.pathfinder.enablePathShortcut = true;
    const smoothed = search(bot);
    assert.equal(smoothed.status, 'success');
    assert.ok(
        smoothed.path.length < original.path.length,
        `expected fewer waypoints after smoothing (before=${original.path.length}, after=${smoothed.path.length})`,
    );
});
