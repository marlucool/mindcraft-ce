// SPDX-License-Identifier: CC0-1.0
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

test('stop during an empty initial path cancels the active goto immediately', async () => {
    const bot = new EventEmitter();
    Object.assign(bot, {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            onGround: true,
            effects: {},
            yaw: 0,
            pitch: 0,
            velocity: new Vec3(0, 0, 0),
        },
        inventory: { items: () => [], slots: [] },
        entities: {},
        controlState: {
            forward: false, back: false, left: false, right: false,
            jump: false, sprint: false, sneak: false,
        },
        clearControlStates() {},
        setControlState() {},
    });
    bot.blockAt = position => {
        const pos = position.floored();
        const name = pos.y >= 64 ? 'air' : 'stone';
        const block = Block.fromStateId(registry.blocksByName[name].defaultState, 0);
        block.position = pos.clone();
        return block;
    };

    pf.pathfinder(bot);
    const goal = { isEnd: () => false, heuristic: () => 100 };
    const pending = bot.pathfinder.goto(goal);

    bot.pathfinder.stop();

    await assert.rejects(pending, { name: 'PathStopped' });
});
