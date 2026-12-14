// SPDX-License-Identifier: CC0-1.0
// world.getNearestFreeSpace(size > 1) must only accept a spot where every cell of the square is empty.
import test from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import * as world from '../src/agent/library/world.js';

// A flat dirt floor at y 63 with air above it, and one block of stone standing on the floor at (1, 64, 0).
function flatWorldBot() {
    const blockAt = (pos) => {
        const p = pos.floored();
        if (p.y === 63) return { name: 'dirt', position: p, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], drops: [1], diggable: true };
        if (p.y === 64 && p.x === 1 && p.z === 0) return { name: 'stone', position: p, boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], drops: [1], diggable: true };
        return { name: 'air', position: p, boundingBox: 'empty', shapes: [], drops: [], diggable: false };
    };
    // The search offers two air cells as candidates: (0, 64, 0), whose 2x2 square includes the stone, and (4, 64, 4).
    return { entity: { position: new Vec3(-4, 64, -4) }, blockAt, findBlocks: () => [new Vec3(0, 64, 0), new Vec3(4, 64, 4)] };
}

test('a 2x2 free space is not reported where one of its cells is occupied', () => {
    const bot = flatWorldBot();
    assert.deepEqual(world.getNearestFreeSpace(bot, 2, 8), new Vec3(4, 64, 4));
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8), new Vec3(0, 64, 0), 'a single cell is still found at once');
});

test('a non-diggable bedrock floor is valid support for a build site', () => {
    const bot = flatWorldBot();
    bot.blockAt = pos => {
        const p = pos.floored();
        if (p.y === 63) return {
            name: 'bedrock', position: p, boundingBox: 'block',
            shapes: [[0, 0, 0, 1, 1, 1]], drops: [], diggable: false,
        };
        if (p.y === 64 && p.x === 1 && p.z === 0) return {
            name: 'stone', position: p, boundingBox: 'block',
            shapes: [[0, 0, 0, 1, 1, 1]], drops: [1], diggable: true,
        };
        return {name: 'air', position: p, boundingBox: 'empty', shapes: [], drops: [], diggable: false};
    };
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8), new Vec3(0, 64, 0));
});

test('cave air is a valid empty cell for construction', () => {
    const candidate = new Vec3(3, 64, 3);
    const bot = {
        entity: {position: new Vec3(-4, 64, -4)},
        findBlocks: ({matching}) => matching({name: 'cave_air'}) ? [candidate] : [],
        blockAt: pos => pos.y === 63
            ? {name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]]}
            : {name: 'cave_air', boundingBox: 'empty', shapes: []},
    };
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8), candidate);
});

test('a partial-height slab is not accepted as full-footprint build support', () => {
    const candidate = new Vec3(3, 64, 3);
    const bot = {
        entity: {position: new Vec3(-4, 64, -4)},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: pos => pos.y === 63
            ? {name: 'stone_slab', boundingBox: 'block', shapes: [[0, 0, 0, 1, 0.5, 1]]}
            : {name: 'air', boundingBox: 'empty', shapes: []},
    };
    assert.equal(world.getNearestFreeSpace(bot, 1, 8), null);
});

test('free-space search does not truncate valid sites behind the first thousand nearby air blocks', () => {
    const feet = new Vec3(0.5, 64, 0.5);
    const center = feet.floored();
    const candidate = new Vec3(12, 64, 0);
    const candidateDistance = candidate.distanceTo(center);
    const distractors = [];
    for (let y = 65; y <= 70; y++) {
        for (let x = -12; x <= 12; x++) {
            for (let z = -12; z <= 12; z++) {
                const position = new Vec3(x, y, z);
                if (position.distanceTo(center) < candidateDistance) distractors.push(position);
            }
        }
    }
    assert.ok(distractors.length > 1000, 'fixture must exceed the old result cap');

    const support = {
        name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
        drops: [], diggable: false,
    };
    const blockAt = position => {
        const p = position.floored();
        if (p.x === candidate.x && p.y === candidate.y - 1 && p.z === candidate.z) return support;
        return {name: 'air', position: p, boundingBox: 'empty', shapes: []};
    };
    const bot = {
        entity: {position: feet, width: 0.6, height: 1.8},
        blockAt,
        findBlocks: ({matching, maxDistance, count}) => [...distractors, candidate]
            .filter(position => position.distanceTo(center) <= maxDistance && matching(blockAt(position)))
            .sort((a, b) => a.distanceTo(center) - b.distanceTo(center))
            .slice(0, count),
    };

    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 16), candidate);
});


test('a new build site requires the above-ground structure volume to be clear', () => {
    const candidate = new Vec3(4, 64, 4);
    const bot = {
        entity: {position: new Vec3(-4, 64, -4)},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: pos => {
            if (pos.y === 63) return {
                name: 'dirt', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
            };
            if (pos.x === 4 && pos.z === 4 && pos.y === 65) return {
                name: 'oak_log', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]],
            };
            return {name: 'air', boundingBox: 'empty', shapes: []};
        },
    };

    // The two lower layers are intentionally underground (offset -2), but a tree
    // trunk in an above-ground layer makes this candidate unsuitable.
    assert.equal(world.getNearestFreeSpace(bot, 1, 8, 1, 4, -2), null);
});

test('build-site clearance preserves intentional underground excavation', () => {
    const candidate = new Vec3(4, 64, 4);
    const bot = {
        entity: {position: new Vec3(-4, 64, -4)},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: pos => pos.y <= 63
            ? {name: 'dirt', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]], diggable: true}
            : {name: 'air', boundingBox: 'empty', shapes: [], diggable: false},
    };

    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8, 1, 4, -2), candidate);
});




test('a negative-offset build site accepts underground cells that are already air', () => {
    const candidate = new Vec3(4, 64, 4);
    const bot = {
        entity: { position: new Vec3(-4, 64, -4) },
        findBlocks: ({ matching }) => matching({ name: 'air' }) ? [candidate] : [],
        blockAt: pos => {
            if (pos.y === 63) return {
                name: 'dirt', boundingBox: 'block',
                shapes: [[0, 0, 0, 1, 1, 1]], diggable: true,
            };
            return { name: 'air', boundingBox: 'empty', shapes: [], diggable: false };
        },
    };
    assert.deepEqual(world.getNearestFreeSpace(bot, 1, 8, 1, 3, -2), candidate);
});

test('a negative-offset build site rejects bedrock in the required excavation volume', () => {
    const candidate = new Vec3(4, 64, 4);
    const bot = {
        entity: { position: new Vec3(-4, 64, -4) },
        findBlocks: ({ matching }) => matching({ name: 'air' }) ? [candidate] : [],
        blockAt: pos => {
            if (pos.y === 63) return {
                name: 'bedrock', boundingBox: 'block',
                shapes: [[0, 0, 0, 1, 1, 1]], diggable: false,
            };
            return { name: 'air', boundingBox: 'empty', shapes: [], diggable: false };
        },
    };
    // Bedrock remains valid as ordinary support for offset-zero builds, but not
    // when this template needs to excavate the block below the anchor.
    assert.equal(world.getNearestFreeSpace(bot, 1, 8, 1, 2, -1), null);
});

test('a negative-offset build site cannot overlap the bot in an upper structure cell', () => {
    const candidate = new Vec3(4, 63, 4);
    const bot = {
        entity: {position: new Vec3(4.5, 64, 4.5), width: 0.6, height: 1.8},
        findBlocks: ({matching}) => matching({name: 'air'}) ? [candidate] : [],
        blockAt: pos => pos.y === 62
            ? {name: 'bedrock', boundingBox: 'block', shapes: [[0, 0, 0, 1, 1, 1]]}
            : {name: 'air', boundingBox: 'empty', shapes: []},
    };

    // The support/anchor cell is below the bot's feet, but the proposed
    // structure extends upward through the cell the bot currently occupies.
    assert.equal(world.getNearestFreeSpace(bot, 1, 8, 1, 4, -1), null);
});
