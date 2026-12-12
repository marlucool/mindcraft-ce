// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { initializeMinecraftData, ingredientsFromPrismarineRecipe } from '../src/utils/mcdata.js';

const registry = minecraftData('1.21.11');

test('recipe ingredient normalisation accepts raw numeric minecraft-data IDs', () => {
    initializeMinecraftData('1.21.11');
    const bambooBlockId = registry.itemsByName.bamboo_block.id;
    assert.deepEqual(
        ingredientsFromPrismarineRecipe({ ingredients: [bambooBlockId] }, registry),
        { bamboo_block: 1 }
    );
});

test('recipe ingredient normalisation accepts Mineflayer ingredient objects and counts', () => {
    const bambooBlockId = registry.itemsByName.bamboo_block.id;
    assert.deepEqual(
        ingredientsFromPrismarineRecipe({
            inShape: [[{ id: bambooBlockId, count: 2 }, null]],
            ingredients: [{ id: bambooBlockId, count: -1 }]
        }, registry),
        { bamboo_block: 3 }
    );
});

test('the real bamboo planks recipe resolves bamboo block requirements', () => {
    const rawRecipe = registry.recipes[registry.itemsByName.bamboo_planks.id]
        .find(recipe => (recipe.ingredients ?? recipe.inShape?.flat() ?? []).some(
            ingredient => ingredient === registry.itemsByName.bamboo_block.id ||
                ingredient?.id === registry.itemsByName.bamboo_block.id
        ));
    assert.ok(rawRecipe, 'minecraft-data should contain the bamboo block recipe');
    assert.deepEqual(
        ingredientsFromPrismarineRecipe(rawRecipe, registry),
        { bamboo_block: 1 }
    );
});
