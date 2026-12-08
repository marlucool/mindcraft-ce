// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import pf from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

const registry = minecraftData('1.21.11');

test('stop during an empty initial path cancels the active goto immediately', async () => {
    const bot = new EventEmitter();
    Object.assign(bot, {
        registry,
        version: '1.21.11',
        game: { minY: -64 },
        entity: { position: new Vec3(0, 64, 0), effects: {} },
        inventory: { items: () => [], slots: [] },
        entities: {},
        blockAt: () => null,
        clearControlStates() {},
        setControlState() {},
    });
    pf.pathfinder(bot);
    const goal = { isEnd: () => false, heuristic: () => 100 };
    const pending = bot.pathfinder.goto(goal);

    bot.pathfinder.stop();

    await assert.rejects(pending, { name: 'PathStopped' });
});
