import test from 'node:test';
import assert from 'node:assert/strict';
import { NPCContoller } from '../src/agent/npc/controller.js';

test('goal selection receives the previous goal outcomes before they are reset', async () => {
    const controller = Object.create(NPCContoller.prototype);
    let receivedPastGoals;
    controller.data = {
        curr_goal: {name: 'old_goal', quantity: 1},
        do_set_goal: true,
        goals: [{name: 'configured_goal', quantity: 1}],
    };
    controller.last_goals = {failed_goal: false, completed_goal: true};
    controller.agent = {
        history: {getHistory: () => []},
        prompter: {
            promptGoalSetting: async (_history, pastGoals) => {
                receivedPastGoals = pastGoals;
                return {name: 'new_goal', quantity: 1};
            },
        },
    };

    await controller.setGoal();

    assert.deepEqual(receivedPastGoals, {
        failed_goal: false,
        completed_goal: true,
        configured_goal: true,
    });
    assert.deepEqual(controller.last_goals, {});
    assert.deepEqual(controller.data.curr_goal, {name: 'new_goal', quantity: 1});
});

test('stale built records without a construction template are safely ignored', () => {
    const controller = Object.create(NPCContoller.prototype);
    controller.data = {
        built: {
            removed_template: {position: {x: 0, y: 64, z: 0}, orientation: 0},
        },
    };
    controller.constructions = {};
    controller.agent = {bot: {entity: {position: {x: 0, y: 64, z: 0}}}};

    assert.deepEqual(controller.getBuiltPositions(), []);
    assert.equal(controller.currentBuilding(), null);
    assert.equal(controller.getBuildingDoor('removed_template'), null);
});
