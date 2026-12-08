// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import pf from 'mineflayer-pathfinder';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);

test('pathfinder recognises all Java vine families as climbable', () => {
    const bot = {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: { effects: {} },
        inventory: { items: () => [], slots: [] },
        entities: {},
        pathfinder: { bestHarvestTool: () => null },
    };
    const movements = new pf.Movements(bot);
    for (const name of [
        'vine',
        'weeping_vines', 'weeping_vines_plant',
        'twisting_vines', 'twisting_vines_plant',
        'cave_vines', 'cave_vines_plant',
    ]) {
        assert.ok(movements.climbables.has(registry.blocksByName[name].id), name);
    }
});
