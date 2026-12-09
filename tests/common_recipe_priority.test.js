// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { getCommonRecipeIngredients, sortCraftingRecipes } from '../src/utils/mcdata.js';

const registry = minecraftData('1.21.11');

test('common recipe ingredients include modern wood families automatically', () => {
    const common = getCommonRecipeIngredients(registry);
    for (const name of [
        'oak_planks', 'oak_log',
        'birch_planks', 'birch_log',
        'spruce_planks', 'spruce_log',
        'mangrove_planks', 'mangrove_log',
        'cherry_planks', 'cherry_log',
        'bamboo_planks', 'bamboo_block',
        'crimson_planks', 'crimson_stem',
        'warped_planks', 'warped_stem',
        'pale_oak_planks', 'pale_oak_log',
        'coal', 'cobblestone',
    ]) {
        assert.ok(common.has(name), `expected ${name} to be treated as a common ingredient`);
    }
});

test('recipes using any common wood family rank ahead of less common ingredients', () => {
    const recipes = [
        [{ stone: 4 }, { craftedCount: 1 }],
        [{ cherry_planks: 2 }, { craftedCount: 4 }],
        [{ pale_oak_log: 1 }, { craftedCount: 4 }],
        [{ coal: 1, cobblestone: 1 }, { craftedCount: 1 }],
    ];

    const sorted = sortCraftingRecipes(recipes, registry);
    assert.deepEqual(sorted.slice(0, 3).map(entry => Object.keys(entry[0])[0]), [
        'cherry_planks', 'pale_oak_log', 'coal',
    ]);
    assert.equal(sorted[3][0].stone, 4);
});
