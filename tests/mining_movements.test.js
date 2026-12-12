// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { createMiningMovements } from '../src/agent/library/mining.js';

const registry = minecraftData('1.21.11');

function botWith(items) {
    return { registry, inventory: { items: () => items } };
}

test('mining approaches enable safe scaffold climbing with available dirt/cobblestone', () => {
    const movements = createMiningMovements(botWith([
        { name: 'dirt', type: registry.itemsByName.dirt.id, count: 4 },
        { name: 'cobblestone', type: registry.itemsByName.cobblestone.id, count: 3 },
    ]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.dontCreateFlow, true);
    assert.equal(movements.countScaffoldingItems(), 7);
    assert.deepEqual(movements.scafoldingBlocks, [
        registry.itemsByName.dirt.id,
        registry.itemsByName.cobblestone.id,
    ]);
});

test('mining movement can use common wood blocks carried as scaffolding', () => {
    const movements = createMiningMovements(botWith([
        { name: 'jungle_log', type: registry.itemsByName.jungle_log.id, count: 2 },
        { name: 'oak_planks', type: registry.itemsByName.oak_planks.id, count: 5 },
    ]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.countScaffoldingItems(), 7);
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.jungle_log.id));
    assert.ok(movements.scafoldingBlocks.includes(registry.itemsByName.oak_planks.id));
});

test('mining movement does not invent scaffold blocks when none are carried', () => {
    const movements = createMiningMovements(botWith([]));
    assert.equal(movements.allow1by1towers, true);
    assert.equal(movements.countScaffoldingItems(), 0);
});
