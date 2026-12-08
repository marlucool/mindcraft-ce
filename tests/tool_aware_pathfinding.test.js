// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { protectUnharvestableBlocks, canContinuePathDig } from '../src/agent/library/skills.js';

test('preferred path excludes blocks without a matching harvest tool', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } },
            dirt: { id: 3, harvestTools: {} },
        }},
        inventory: { items: () => [] },
        heldItem: null,
    };
    const movements = { blocksCantBreak: new Set() };
    assert.equal(protectUnharvestableBlocks(bot, movements), movements);
    assert.deepEqual([...movements.blocksCantBreak].sort((a, b) => a - b), [1, 2]);
});

test('tool carried anywhere in inventory is sufficient for the preferred path', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } },
        }},
        inventory: { items: () => [{ type: 101 }] },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.deepEqual([...movements.blocksCantBreak], [2]);
});

test('held tool is considered even if inventory listing omits it', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: { stone: { id: 1, harvestTools: { 101: true } } } },
        inventory: { items: () => [] },
        heldItem: { type: 101 },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.equal(movements.blocksCantBreak.size, 0);
});

test('creative mode leaves harvest restrictions untouched', () => {
    const bot = {
        game: { gameMode: 'creative' },
        registry: { blocksByName: { stone: { id: 1, harvestTools: { 101: true } } } },
        inventory: { items: () => [] },
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.equal(movements.blocksCantBreak.size, 0);
});

test('diggable blocks remain valid escape-route targets even without harvestable drops', () => {
    const bot = { digTime: block => block.digMs };
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: 5000 }), true);
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: 20000 }), false);
    assert.equal(canContinuePathDig(bot, { diggable: true, digMs: Infinity }), false);
    assert.equal(canContinuePathDig(bot, { diggable: false, digMs: 500 }), false);
    assert.equal(canContinuePathDig(bot, null), false);
});
