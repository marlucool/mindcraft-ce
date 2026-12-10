// The candidate air cell must not overlap the bot's physical body.
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import * as world from '../src/agent/library/world.js';

function botOnFlatGround(position) {
    const blockAt = pos => {
        const p = pos.floored();
        if (p.y === 63) return { name: 'dirt', position: p, drops: [1], diggable: true };
        return { name: 'air', position: p, drops: [], diggable: false };
    };
    const cells = [0, 1, 2, 3].map(x => new Vec3(x, 64, 0));
    const feet = position.floored();
    const findBlocks = ({ matching }) => cells.filter(cell => matching(blockAt(cell)))
        .sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet));
    return { entity: { position, width: 0.6, height: 1.8 }, blockAt, findBlocks };
}

test('free-space search excludes the cell occupied by the bot', () => {
    const bot = botOnFlatGround(new Vec3(0.5, 64, 0.5));
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8), new Vec3(1, 64, 0));
});

test('free-space search excludes cells partially intersecting the bot body', () => {
    const bot = botOnFlatGround(new Vec3(0.9, 64, 0.5));
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8), new Vec3(2, 64, 0));
});

test('multi-cell placement space remains clear of the bot body', () => {
    const bot = botOnFlatGround(new Vec3(1.5, 64, 0.5));
    assert.deepEqual(world.getNearestFreeSpace(bot, 2, 8), new Vec3(2, 64, 0));
});
