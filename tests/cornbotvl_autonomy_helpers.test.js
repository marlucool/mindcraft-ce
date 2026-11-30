// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import {
    calculateRecipeCraftLimit,
    canContinuePathDig,
    findPlaceHerePosition,
    protectUnharvestableBlocks
} from '../src/agent/library/skills.js';

test('the preferred non-destructive path excludes tool-gated blocks when the bot has no matching tool', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } },
            dirt: { id: 3, harvestTools: {} }
        }},
        inventory: { items: () => [] },
        heldItem: null
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.deepEqual([...movements.blocksCantBreak].sort(), [1, 2]);
});

test('pathfinding considers tools anywhere in inventory, not just the held slot', () => {
    const bot = {
        game: { gameMode: 'survival' },
        registry: { blocksByName: {
            stone: { id: 1, harvestTools: { 101: true } },
            oak_log: { id: 2, harvestTools: { 102: true } }
        }},
        inventory: { items: () => [{ type: 101 }] },
        heldItem: null
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.deepEqual([...movements.blocksCantBreak], [2]);
});

test('creative mode does not apply harvest-tool path restrictions', () => {
    const bot = {
        game: { gameMode: 'creative' },
        registry: { blocksByName: { stone: { id: 1, harvestTools: { 101: true } } } },
        inventory: { items: () => [] }
    };
    const movements = { blocksCantBreak: new Set() };
    protectUnharvestableBlocks(bot, movements);
    assert.equal(movements.blocksCantBreak.size, 0);
});

function placementBot({ blocked = [], unsupported = [] } = {}) {
    const position = new Vec3(0.5, 64, 0.5);
    const blockedSet = new Set(blocked);
    const unsupportedSet = new Set(unsupported);
    return {
        entity: { position, yaw: 0 },
        blockAt(pos) {
            const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
            if (unsupportedSet.has(key)) return null;
            if (blockedSet.has(key)) return { name: 'stone', boundingBox: 'block' };
            if (pos.y === 63) return { name: 'stone', boundingBox: 'block' };
            return { name: 'air', boundingBox: 'empty' };
        }
    };
}

test('!placeHere targets a supported adjacent cell in front, not the bot cell', () => {
    const bot = placementBot();
    const target = findPlaceHerePosition(bot);
    assert.ok(target);
    assert.deepEqual([target.x, target.y, target.z], [0, 64, 1]);
});

test('!placeHere checks another side when the front cell is occupied', () => {
    const bot = placementBot({ blocked: ['0,64,1'] });
    const target = findPlaceHerePosition(bot);
    assert.ok(target);
    assert.deepEqual([target.x, target.y, target.z], [1, 64, 0]);
});

test('!placeHere fails safely when there is no supported adjacent space', () => {
    const bot = placementBot({
        blocked: ['0,64,1', '1,64,0', '-1,64,0', '0,64,-1'],
        unsupported: ['0,63,1', '1,63,0', '-1,63,0', '0,63,-1']
    });
    assert.equal(findPlaceHerePosition(bot), null);
});

test('craft limits correctly handle negative shapeless recipe ingredient counts', () => {
    assert.deepEqual(
        calculateRecipeCraftLimit({ oak_log: 58 }, { oak_log: -1 }),
        { num: 58, limitingResource: 'oak_log' }
    );
});

test('craft limits report the most constrained ingredient for shaped recipes', () => {
    assert.deepEqual(
        calculateRecipeCraftLimit({ oak_log: 12, stick: 3 }, { oak_log: 1, stick: 2 }),
        { num: 1, limitingResource: 'stick' }
    );
});

test('craft limits leave recipes with no consumable ingredients unbounded', () => {
    assert.deepEqual(calculateRecipeCraftLimit({}, {}), { num: Infinity, limitingResource: null });
});

test('a destructive escape path may dig a diggable block even when it cannot harvest drops', () => {
    const stoneWithoutPickaxe = { name: 'stone', diggable: true, canHarvest: () => false };
    const bedrock = { name: 'bedrock', diggable: false, canHarvest: () => false };
    assert.equal(canContinuePathDig(stoneWithoutPickaxe), true);
    assert.equal(canContinuePathDig(bedrock), false);
    assert.equal(canContinuePathDig(null), false);
});
