// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import {
    calculateRecipeCraftLimit,
    findPlaceHerePosition
} from '../src/agent/library/skills.js';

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

test('!placeHere selects a supported adjacent cell in front, not the bot cell', () => {
    const target = findPlaceHerePosition(placementBot());
    assert.ok(target);
    assert.deepEqual([target.x, target.y, target.z], [0, 64, 1]);
});

test('!placeHere checks another side when the front cell is occupied', () => {
    const target = findPlaceHerePosition(placementBot({ blocked: ['0,64,1'] }));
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

test('craft limits use the absolute count for shapeless recipe ingredients', () => {
    assert.deepEqual(
        calculateRecipeCraftLimit({ oak_log: 58 }, { oak_log: -1 }),
        { num: 58, limitingResource: 'oak_log' }
    );
});

test('craft limits use the most constrained ingredient for shaped recipes', () => {
    assert.deepEqual(
        calculateRecipeCraftLimit({ oak_log: 12, stick: 3 }, { oak_log: 1, stick: 2 }),
        { num: 1, limitingResource: 'stick' }
    );
});

test('craft limits return zero when no complete batch can be made', () => {
    assert.deepEqual(
        calculateRecipeCraftLimit({ oak_log: 0 }, { oak_log: -1 }),
        { num: 0, limitingResource: 'oak_log' }
    );
});
