// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { findPlaceHerePosition } from '../src/agent/library/skills.js';

function placementBot({ blocked = [], unsupported = [], replaceable = 'air' } = {}) {
    const position = new Vec3(0.5, 64, 0.5);
    const blockedSet = new Set(blocked);
    const unsupportedSet = new Set(unsupported);
    return {
        entity: { position, yaw: 0 },
        blockAt(pos) {
            const key = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
            if (unsupportedSet.has(key)) return null;
            if (pos.y === 63) return { name: 'stone', boundingBox: 'block' };
            if (blockedSet.has(key)) return { name: 'stone', boundingBox: 'block' };
            return { name: replaceable, boundingBox: 'empty' };
        }
    };
}

test('selects a supported adjacent cell in front, not the bot occupied cell', () => {
    const target = findPlaceHerePosition(placementBot());
    assert.ok(target);
    assert.deepEqual([target.x, target.y, target.z], [0, 64, 1]);
});

test('checks another side when the forward cell is occupied', () => {
    const target = findPlaceHerePosition(placementBot({ blocked: ['0,64,1'] }));
    assert.ok(target);
    assert.deepEqual([target.x, target.y, target.z], [1, 64, 0]);
});

test('rejects positions without a solid support block', () => {
    const bot = placementBot({ unsupported: ['0,63,1', '1,63,0', '-1,63,0', '0,63,-1'] });
    assert.equal(findPlaceHerePosition(bot), null);
});

test('accepts modern air variants and replaceable plants that placeBlock treats as empty', () => {
    for (const name of ['air', 'cave_air', 'void_air', 'water', 'lava', 'seagrass', 'tall_seagrass', 'fire']) {
        const target = findPlaceHerePosition(placementBot({ replaceable: name }));
        assert.ok(target, `${name} should be a replaceable placement target`);
    }
});

test('returns null when the bot position or block lookup is unavailable', () => {
    assert.equal(findPlaceHerePosition({ entity: null, blockAt() {} }), null);
    assert.equal(findPlaceHerePosition({ entity: { position: new Vec3(0, 64, 0) } }), null);
});
