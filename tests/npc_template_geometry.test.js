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
