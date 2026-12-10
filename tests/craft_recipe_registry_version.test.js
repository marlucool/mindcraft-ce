// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import minecraftData from 'minecraft-data';
import * as mc from '../src/utils/mcdata.js';
import { craftRecipe } from '../src/agent/library/skills.js';

test('craftRecipe uses the connected bot registry when shared game data is stale', async () => {
    mc.initializeMinecraftData('1.21.6');
    const registry = minecraftData('1.21.11');
    const tableId = registry.itemsByName.crafting_table.id;
    const planksId = registry.itemsByName.oak_planks.id;

    assert.notEqual(mc.getItemId('crafting_table'), tableId,
        'this fixture deliberately models the stale 1.21.6 output item ID');

    const recipe = {
        ingredients: [{ id: planksId, count: -4 }],
        result: { id: tableId, count: 1 },
    };
    const slots = Array(36).fill(null);
    slots[9] = { name: 'oak_planks', type: planksId, count: 4 };
    const bot = {
        registry,
        output: '',
        entity: { position: new Vec3(0.5, 64, 0.5) },
        game: { gameMode: 'survival' },
        inventory: { slots, items: () => slots.filter(Boolean) },
        findBlocks: () => [],
        blockAt: () => null,
        recipesFor: id => {
            bot.requestedItemId = id;
            return id === tableId ? [recipe] : [];
        },
        async craft(selectedRecipe, count, station) {
            bot.crafted = { selectedRecipe, count, station };
        },
    };

    assert.equal(await craftRecipe(bot, 'crafting_table', 1), true);
    assert.equal(bot.requestedItemId, tableId);
    assert.equal(bot.crafted.selectedRecipe, recipe);
    assert.equal(bot.crafted.count, 1);
    assert.equal(bot.crafted.station, null);
});
