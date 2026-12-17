// A player who isn't online cannot be followed. An online player outside entity-tracking range
// remains a valid follow target, so the action waits until the entity returns or the player logs out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Vec3 from 'vec3';
import { ActionManager } from '../src/agent/action_manager.js';
import * as skills from '../src/agent/library/skills.js';

// A bot alone in view. `online` lists the other players on the server, none of whom it can see.
function loneBot(online = []) {
    const me = { id: 1, type: 'player', username: 'Andy', position: new Vec3(0, 64, 0) };
    const players = Object.fromEntries(online.map(username => [username, { username }]));
    return { username: 'Andy', players, entities: { 1: me }, entity: me, output: '', interrupt_code: false,
        modes: { isOn: () => false, pause: () => {}, unpause: () => {} } };
}

test('a player who is not online is reported as not online, at once', async () => {
    const bot = loneBot();
    assert.equal(await skills.followPlayer(bot, 'Steve'), false);
    assert.equal(bot.output, '', 'an unavailable player is rejected without narration');
});

test('a player online but out of view is followed until they return or log out', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const bot = loneBot(['Steve']);
    let result;
    const following = skills.followPlayer(bot, 'steve').then(value => { result = value; });

    // Being outside the entity tracking range is not a terminal failure.
    for (let waited = 0; waited < 14000; waited += 500) {
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(500);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(result, undefined, 'the follow remains pending while Steve is online');

    // A logout is terminal and must settle the pending follow.
    delete bot.players.Steve;
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    await following;
    assert.equal(result, false);
    assert.match(bot.output, /Stopped following Steve: player is no longer available/);
});

function manager() {
    const bot = Object.assign(new EventEmitter(), { output: '', interrupt_code: false });
    const agent = { bot, clearBotLogs: () => { bot.output = ''; bot.interrupt_code = false; }, requestInterrupt: () => {} };
    return new ActionManager(agent);
}

test('a resumable action that fails is not resumed on idle', async () => {
    const actions = manager();
    let runs = 0;
    const result = await actions.runAction('follow', async () => { runs++; return false; }, { resume: true, timeout: 0 });
    assert.equal(result.status, 'failed');
    assert.equal((await actions.resumeAction()).success, false);
    assert.equal(runs, 1);
});

test('a resumable action that succeeds is still resumed on idle', async () => {
    const actions = manager();
    let runs = 0;
    await actions.runAction('follow', async () => { runs++; return true; }, { resume: true, timeout: 0 });
    assert.equal((await actions.resumeAction()).success, true);
    assert.equal(runs, 2);
});

test('a follow begun on where the player was last seen goes after the live player once they are back in view', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
    const registryFactory = (await import('prismarine-registry')).default;
    const { default: settings } = await import('../settings.js');
    const bot = loneBot(['Steve']);
    // Keep this unit test independent of the user's 'auto' game-version setting.
    bot.registry = registryFactory('1.21.11');
    const goals = [];
    bot.pathfinder = { setMovements() {}, setGoal: goal => goals.push(goal), stop() {} };
    // Out of view: what the bot knows of Steve is a stand-in, where he was last seen.
    const lastSeen = { id: 2, type: 'player', username: 'Steve', position: new Vec3(6, 64, 0) };
    bot.entities[2] = lastSeen;
    const following = skills.followPlayer(bot, 'Steve');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(goals.at(-1).entity, lastSeen);
    // He comes back into view, somewhere else.
    const live = { id: 2, type: 'player', username: 'Steve', position: new Vec3(-8, 64, 3) };
    bot.entities[2] = live;
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(goals.at(-1).entity, live, 'the follow goes after the live player');
    bot.interrupt_code = true;
    t.mock.timers.tick(500);
    assert.equal(await following, null, 'an interrupted follow yields to the resumable action manager');
});
