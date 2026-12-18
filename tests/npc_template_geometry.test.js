import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Vec3 } from 'vec3';
import { NPCContoller } from '../src/agent/npc/controller.js';

test('NPC construction templates keep rectangular footprints and normalize missing offsets', () => {
    const controller = Object.create(NPCContoller.prototype);
    controller.agent = { bot: { on() {} } };
    controller.constructions = {};
    controller.data = { built: {} };
    controller.init();

    const house = controller.constructions.small_wood_house;
    assert.equal(house.blocks[0][0].length, 5, 'the house remains five blocks wide');
    assert.equal(house.blocks[0].length, 7, 'the house remains seven blocks deep');
    assert.equal(house.offset, -1);

    controller.constructions.offsetless = { blocks: [[['planks']]] };
    controller.data.built = {
        offsetless: { position: { x: 10, y: 20, z: 30 }, orientation: 0 }
    };
    controller.agent.bot.entity = { position: new Vec3(10.5, 20, 30.5) };

    assert.deepEqual(controller.getBuiltPositions(), [{ x: 10, y: 20, z: 30 }]);
    assert.equal(controller.currentBuilding(), 'offsetless');
});


test('NPC migrates legacy square-padded saved origins once for quarter-turn builds', () => {
    const controller = Object.create(NPCContoller.prototype);
    const house = {offset: 0, blocks: [Array.from({length: 7}, () => Array(5).fill(''))]};
    // The migration resolves a construction by each saved building key.
    controller.constructions = {north: house, south: house, west: house};
    controller.data = {
        built: {
            north: {position: {x: 10, y: 64, z: 20}, orientation: 1},
            south: {position: {x: 30, y: 64, z: 40}, orientation: 2},
            west: {position: {x: 50, y: 64, z: 60}, orientation: 3},
        }
    };
    controller.migrateSavedGeometry();

    assert.deepEqual(controller.data.built.north.position, {x: 10, y: 64, z: 20});
    assert.deepEqual(controller.data.built.south.position, {x: 32, y: 64, z: 40});
    assert.deepEqual(controller.data.built.west.position, {x: 50, y: 64, z: 62});
    assert.ok(Object.values(controller.data.built).every(built => built.geometryVersion === 2));

    controller.migrateSavedGeometry();
    assert.deepEqual(controller.data.built.south.position, {x: 32, y: 64, z: 40},
        'migrating twice must not shift the saved origin again');
});

test('rotated rectangular NPC doorway uses the swapped output dimensions', () => {
    const rows = Array.from({length: 7}, () => Array(5).fill(''));
    rows[5][2] = 'door';
    const controller = Object.create(NPCContoller.prototype);
    controller.constructions = {house: {offset: 0, blocks: [rows]}};
    controller.data = {
        built: {house: {position: {x: 10, y: 64, z: 20}, orientation: 1, geometryVersion: 2}}
    };
    assert.deepEqual(controller.getBuildingDoor('house'), {x: 11, y: 64, z: 22});
});
