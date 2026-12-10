// SPDX-License-Identifier: CC0-1.0
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import blockFactory from 'prismarine-block';
import pf from 'mineflayer-pathfinder';
import { Vec3 } from 'vec3';

const VERSION = '1.21.11';
const registry = minecraftData(VERSION);
const Block = blockFactory(VERSION);

function setBlockState(name, properties = {}) {
    const info = registry.blocksByName[name];
    assert.ok(info, `expected ${name} in Minecraft data`);
    for (let stateId = info.minStateId; stateId <= info.maxStateId; stateId++) {
        const block = Block.fromStateId(stateId, 0);
        if (Object.entries(properties).every(([key, value]) => block.getProperties()[key] === value)) {
            return stateId;
        }
    }
    throw new Error(`No state for ${name} with ${JSON.stringify(properties)}`);
}

function fixtureWithStateIds(stateIds) {
    const bot = {
        registry,
        version: VERSION,
        game: { minY: -64 },
        entity: { effects: {} },
        inventory: { items: () => [], slots: [] },
        entities: {},
        pathfinder: { bestHarvestTool: () => null },
        blockAt(position) {
            const pos = position.floored();
            const stateId = stateIds[pos.toString()] ?? registry.blocksByName.air.defaultState;
            const block = Block.fromStateId(stateId, 0);
            block.position = pos.clone();
            return block;
        },
    };
    return new pf.Movements(bot);
}

const at = (x, y, z) => new Vec3(x, y, z);

test('continuous climbable surfaces generate an explicit two-block climb-to-top transition', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
    });
    const neighbors = [];
    movements.getMoveClimbTop({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);

    assert.equal(neighbors.length, 1);
    assert.deepEqual([neighbors[0].x, neighbors[0].y, neighbors[0].z], [0, 66, 0]);
    assert.deepEqual(neighbors[0].toPlace, []);
});


test('an isolated climbable block does not create an unsupported two-block shortcut', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
    });
    const neighbors = [];
    movements.getMoveClimbTop({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);
    assert.equal(neighbors.length, 0);
});

test('closed wooden trapdoors above a continuous climb generate an interaction transition', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 66, 0).toString()]: setBlockState('oak_trapdoor', { open: false }),
    });
    const neighbors = [];
    const node = { x: 0, y: 64, z: 0, remainingBlocks: 0 };
    movements.getMoveClimbUpThroughTrapdoor(node, neighbors);
    movements.getMoveClimbTop(node, neighbors);

    // The generic climb must not replace the action-bearing trapdoor transition.
    assert.equal(neighbors.length, 1);
    assert.deepEqual([neighbors[0].x, neighbors[0].y, neighbors[0].z], [0, 66, 0]);
    assert.ok(neighbors[0].toPlace.some(action =>
        action.useOne && action.x === 0 && action.y === 66 && action.z === 0
    ));
});

test('already-open or iron trapdoors are not treated as a player-openable climb exit', () => {
    const openMovements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 66, 0).toString()]: setBlockState('oak_trapdoor', { open: true }),
    });
    const openNeighbors = [];
    openMovements.getMoveClimbUpThroughTrapdoor({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, openNeighbors);
    assert.equal(openNeighbors.length, 0);

    const ironMovements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 66, 0).toString()]: registry.blocksByName.iron_trapdoor.defaultState,
    });
    const ironNeighbors = [];
    ironMovements.getMoveClimbUpThroughTrapdoor({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, ironNeighbors);
    assert.equal(ironNeighbors.length, 0);
});


test('a closed trapdoor is not traversable when door opening is disabled', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 66, 0).toString()]: setBlockState('oak_trapdoor', { open: false }),
    });
    movements.canOpenDoors = false;
    const neighbors = [];
    movements.getMoveClimbUpThroughTrapdoor({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);
    assert.equal(neighbors.length, 0);
});

test('climb-to-top rejects a destination with blocked head clearance when digging is disabled', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 67, 0).toString()]: registry.blocksByName.stone.defaultState,
    });
    movements.canDig = false;
    const neighbors = [];
    movements.getMoveClimbTop({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);
    assert.equal(neighbors.length, 0);
});

test('trapdoor climb rejects blocked head clearance when digging is disabled', () => {
    const movements = fixtureWithStateIds({
        [at(0, 64, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 65, 0).toString()]: registry.blocksByName.vine.defaultState,
        [at(0, 66, 0).toString()]: setBlockState('oak_trapdoor', { open: false }),
        [at(0, 67, 0).toString()]: registry.blocksByName.stone.defaultState,
    });
    movements.canDig = false;
    const neighbors = [];
    movements.getMoveClimbUpThroughTrapdoor({ x: 0, y: 64, z: 0, remainingBlocks: 0 }, neighbors);
    assert.equal(neighbors.length, 0);
});
