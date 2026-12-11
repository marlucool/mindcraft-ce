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

test('NPC clears an unrecoverable saved home before the no-home bedtime routine', async () => {
    const controller = Object.create(NPCContoller.prototype);
    const actions = [];
    controller.data = {
        do_routine: true,
        home: 'removed_home_template',
        curr_goal: null,
    };
    controller.agent = {
        bot: {time: {timeOfDay: 14000}, emit() {}},
        isIdle: () => true,
        actions: {
            runAction: async (name, fn) => {
                actions.push(name);
                if (name === 'npc:moveAway' || name === 'npc:bed') {
                    return {success: true};
                }
                const value = await fn();
                return {success: value !== false};
            },
        },
    };
    controller.currentBuilding = () => null;
    controller.getBuildingDoor = () => null;

    await controller.executeNext();

    assert.equal(controller.data.home, null);
    assert.deepEqual(actions, ['npc:moveAway', 'npc:bed']);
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
    controller.getBuildingDoor = () => ({x: 1, y: 64, z: 0});
    controller.returnHomeThroughDoor = async doorPos => {
        assert.deepEqual(doorPos, {x: 1, y: 64, z: 0});
        return false;
    };

    // The first action is the routine's normal repositioning. The recorded
    // doorway exists, but the approach itself fails, so bedtime must be skipped.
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


test('NPC can leave through a verified open passage when its recorded door block is gone', async () => {
    const controller = Object.create(NPCContoller.prototype);
    const calls = [];
    controller.agent = {
        bot: {
            blockAt(position) {
                if (position.y === 64) return {name: 'air', boundingBox: 'empty'};
                if (position.y === 65) return {name: 'air', boundingBox: 'empty'};
                if (position.y === 63) return {name: 'stone', boundingBox: 'block'};
                return null;
            },
        },
    };

    const result = await controller.exitBuildingThroughDoor(
        { x: 1, y: 64, z: 0 },
        {
            useDoor: async () => { calls.push('useDoor'); return false; },
            goToPosition: async (_bot, x, y, z, radius, movementOptions) => {
                calls.push(['goToPosition', x, y, z, radius, movementOptions]);
                return true;
            },
            moveAway: async (_bot, distance) => {
                calls.push(['moveAway', distance]);
                return true;
            },
        }
    );

    assert.equal(result, true);
    assert.equal(calls[0], 'useDoor');
    assert.deepEqual(calls[1].slice(0, 5), ['goToPosition', 1, 64, 0, 0]);
    assert.deepEqual(calls[1][5], {
        allowDigging: false,
        allowScaffolding: false,
        allowDoorInteraction: false,
        allowParkour: false,
    });
    assert.deepEqual(calls[2], ['moveAway', 2]);
});

test('nighttime return clears an open but unreachable home doorway and continues bedtime', async () => {
    const controller = Object.create(NPCContoller.prototype);
    controller.data = {home: 'home'};
    const options = {
        useDoor: async () => false,
        goToPosition: async (_bot, _x, _y, _z, _radius, movementOptions) => {
            assert.deepEqual(movementOptions, {
                allowDigging: false,
                allowScaffolding: false,
                allowDoorInteraction: false,
                allowParkour: false,
            });
            return false;
        },
    };
    controller.agent = {
        bot: {
            blockAt(position) {
                if (position.y === 64 || position.y === 65) return {name: 'air', boundingBox: 'empty'};
                if (position.y === 63) return {name: 'stone', boundingBox: 'block'};
                return null;
            },
        },
    };

    assert.equal(
        await controller.returnHomeThroughDoor({x: 1, y: 64, z: 0}, options),
        false
    );
    assert.equal(controller.data.home, null);
});

test('nighttime return does not use another door when the recorded opening is blocked', async () => {
    const controller = Object.create(NPCContoller.prototype);
    controller.data = {home: 'home'};
    let triedNavigation = false;
    controller.agent = {
        bot: {
            blockAt(position) {
                if (position.y === 64) return {
                    name: 'oak_door',
                    boundingBox: 'block',
                    getProperties: () => ({open: false}),
                };
                if (position.y === 65) return {name: 'air', boundingBox: 'empty'};
                if (position.y === 63) return {name: 'stone', boundingBox: 'block'};
                return null;
            },
        },
    };

    const result = await controller.returnHomeThroughDoor(
        {x: 1, y: 64, z: 0},
        {
            useDoor: async () => false,
            goToPosition: async () => { triedNavigation = true; return true; },
        }
    );
    assert.equal(result, false);
    assert.equal(triedNavigation, false);
    assert.equal(controller.data.home, 'home');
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
