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

test('NPC does not attempt bedtime when returning home has no usable door', async () => {
    const controller = Object.create(NPCContoller.prototype);
    const actions = [];
    let bedAttempted = false;
    controller.data = {
        do_routine: true,
        home: 'home',
        curr_goal: {name: 'old_goal', quantity: 1},
    };
    controller.agent = {
        bot: {time: {timeOfDay: 14000}, emit() {}},
        isIdle: () => true,
        actions: {
            runAction: async (name, fn) => {
                actions.push(name);
                if (name === 'npc:moveAway') return {success: true};
                const value = await fn();
                return {success: value !== false};
            },
        },
    };
    controller.currentBuilding = () => null;
    controller.getBuildingDoor = () => null;

    // The first action is the routine's normal repositioning.
    controller.agent.actions.runAction = async (name, fn) => {
        actions.push(name);
        if (name === 'npc:moveAway') return {success: true};
        if (name === 'npc:returnHome') {
            const value = await fn();
            return {success: value !== false};
        }
        if (name === 'npc:bed') bedAttempted = true;
        return {success: true};
    };

    await controller.executeNext();

    assert.deepEqual(actions, ['npc:moveAway', 'npc:returnHome']);
    assert.equal(bedAttempted, false);
});


test('NPC does not continue daytime work inside home when its doorway is missing', async () => {
    const controller = Object.create(NPCContoller.prototype);
    const actions = [];
    let goalAttempted = false;
    controller.data = {
        do_routine: true,
        home: 'home',
        curr_goal: {name: 'work_goal', quantity: 1},
    };
    controller.agent = {
        bot: {time: {timeOfDay: 9000}, emit() {}},
        isIdle: () => true,
        actions: {
            runAction: async (name, fn) => {
                actions.push(name);
                if (name === 'npc:moveAway') return {success: true};
                const value = await fn();
                return {success: value !== false};
            },
        },
    };
    controller.currentBuilding = () => 'home';
    controller.getBuildingDoor = () => null;
    controller.executeGoal = async () => { goalAttempted = true; };

    await controller.executeNext();

    assert.deepEqual(actions, ['npc:moveAway', 'npc:exitBuilding']);
    assert.equal(goalAttempted, false);
});


test('NPC without a configured home does not try to exit when outside any building', async () => {
    const controller = Object.create(NPCContoller.prototype);
    const actions = [];
    let goalAttempted = false;
    controller.data = {
        do_routine: true,
        home: null,
        curr_goal: {name: 'work_goal', quantity: 1},
    };
    controller.agent = {
        bot: {time: {timeOfDay: 9000}, emit() {}},
        isIdle: () => true,
        actions: {
            runAction: async (name, fn) => {
                actions.push(name);
                if (name === 'npc:moveAway') return {success: true};
                const value = await fn();
                return {success: value !== false};
            },
        },
    };
    controller.currentBuilding = () => null;
    controller.getBuildingDoor = () => null;
    controller.executeGoal = async () => { goalAttempted = true; };

    await controller.executeNext();

    assert.deepEqual(actions, ['npc:moveAway']);
    assert.equal(goalAttempted, true);
});
